#!/usr/bin/env node
/**
 * The live canary driver: runs every check in `tools/canary/checks/` against one signed-in browser,
 * either a Browserless cloud session, which signs the test account in through 1Password on each run, or a
 * local Chrome or Chromium reached through `--endpoint`, and turns the results into an exit code and
 * the next step for a person.
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { URL, fileURLToPath, pathToFileURL } from 'node:url';
import {
  ArgumentError,
  DEFAULT_RANGE_DAYS,
  createCalendarPageSession,
  createCdpTransport,
  createPageSession,
  loadCalendarDecoder,
  parseArgs as readSharedArgs,
  parsePositiveInt,
  runWireCanary,
  withElectronStubbed,
} from './checks/calendar-sync.mjs';
import { createAtomTransport, loadAtomPoller, runAtomCanary } from './checks/gmail-atom.mjs';
import { runCalendarPollerCanary } from './checks/calendar-poller.mjs';
import { runRecurrenceCanary } from './checks/calendar-recurrence.mjs';
import { runInvitesCanary } from './checks/calendar-invites.mjs';
import { runTasksCanary } from './checks/calendar-tasks.mjs';
import { createCategoryTransport, runCategoriesCanary } from './checks/gmail-categories.mjs';
import {
  loadMagimailCss,
  recordMagimailCssBaselines,
  runMagimailCssCheck,
} from './checks/magimail-css.mjs';
import {
  loadMagicalCss,
  recordMagicalCssBaselines,
  runMagicalCssCheck,
} from './checks/magical-css.mjs';
import { DEFAULT_BASELINE_DIR } from './checks/css-visual.mjs';
import {
  BROWSERLESS_INTEGRATION_ENV,
  BROWSERLESS_TOKEN_ENV,
  CANARY_OP_ITEM_ENV,
  buildCloudUrl,
  createCloudConnector,
  createRedactor,
  redactingWriter,
} from './browserless/browserless.mjs';
import { openLocalPages } from './local-browser.mjs';

const require = createRequire(import.meta.url);

/** The loopback port a local browser publishes CDP on by default. */
export const DEFAULT_ENDPOINT = 'http://127.0.0.1:9222';

/** The pages every check attaches to, which a browser the driver opens them in may have none of. */
export const SIGNED_IN_PAGES = ['https://calendar.google.com/', 'https://mail.google.com/'];

/** Hosts that answer on the machine the driver runs on. */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** What each check needs, since a check cannot know where its account signs in. */
const CHECK_WORDING = {
  'calendar-sync': {
    pageHost: 'calendar.google.com',
    source: 'apps/magical/src/main/calendar-decoder.ts',
  },
  'calendar-poller': {
    pageHost: 'calendar.google.com',
    source: 'apps/magical/src/main/owners/calendar/calendar-poller.ts',
  },
  'calendar-recurrence': {
    pageHost: 'calendar.google.com',
    source: 'apps/magical/src/main/calendar-recurrence.ts',
  },
  'calendar-invites': {
    pageHost: 'calendar.google.com',
    source: 'apps/magical/src/main/calendar-decoder.ts',
  },
  'calendar-tasks': {
    pageHost: 'calendar.google.com',
    source: 'apps/magical/src/lib/tasks-decoder.ts',
  },
  'gmail-atom': {
    pageHost: 'mail.google.com',
    source: 'apps/magimail/src/main/owners/mailbox/atom-poller.ts',
  },
  'gmail-categories': {
    pageHost: 'mail.google.com',
    source: 'apps/magimail/src/main/owners/mailbox/atom-poller.ts',
  },
  'magimail-css': {
    pageHost: 'mail.google.com',
    source: 'apps/magimail/src/main/css.ts',
  },
  'magical-css': {
    pageHost: 'calendar.google.com',
    source: 'apps/magical/src/lib/calendar-css.ts',
  },
};

export const USAGE = `Usage: node tools/canary/run.mjs [options]

Runs the calendar, Tasks, Gmail feed and injected-stylesheet checks over CDP against a local
Chrome or Chromium, or against a Browserless cloud browser.

Options:
  --endpoint <url>            CDP endpoint a local browser publishes (default: ${DEFAULT_ENDPOINT})
  --allow-remote-endpoint     Permit an endpoint that is not on this machine
  --cloud                     Use a Browserless cloud browser instead of a local browser
  --cloud-integration <id>    1Password integration for the cloud sign-in (or ${BROWSERLESS_INTEGRATION_ENV})
  --op-item <vault/item>      1Password item for the test account's sign-in (or ${CANARY_OP_ITEM_ENV})
  --open-pages                Open the calendar and mail pages the browser does not have
  --skip-css                  Skip the two injected-stylesheet checks
  --target <match>            Filter the page target by a substring of its title
  --range <days>              Event range in days to fetch (default: ${DEFAULT_RANGE_DAYS})
  --css-baseline-dir <path>   Where the CSS visual baselines live (default: ${DEFAULT_BASELINE_DIR})
  --record-css-baseline       Record missing CSS baselines and exit; refuses to replace one
  --adopt-css-baseline        With --record-css-baseline, replace an existing baseline
  --help, -h                  Show this help message`;

const FLAGS = {
  endpoint: { key: 'endpoint' },
  'allow-remote-endpoint': { key: 'allowRemoteEndpoint', takesValue: false },
  cloud: { key: 'cloud', takesValue: false },
  'cloud-integration': { key: 'cloudIntegration' },
  'op-item': { key: 'opItem' },
  'open-pages': { key: 'openPages', takesValue: false },
  'skip-css': { key: 'skipCss', takesValue: false },
  target: { key: 'targetMatch' },
  range: { key: 'rangeDays', read: parsePositiveInt },
  'css-baseline-dir': { key: 'cssBaselineDir' },
  'record-css-baseline': { key: 'recordCssBaseline', takesValue: false },
  'adopt-css-baseline': { key: 'adoptCssBaseline', takesValue: false },
};

/**
 * Reads the driver's command line, refusing anything it would have to guess at.
 *
 * A CDP endpoint hands over the signed-in browser, so the driver opens one only where it runs
 * unless the caller passes `--allow-remote-endpoint`. `--cloud` reaches the Browserless browser
 * instead, which is remote by definition and authorised by its token, so it takes neither flag.
 * `--cloud-integration` and `--op-item` belong to that browser: a local browser is signed in by
 * the person who started it. `--open-pages` applies to both, since either may be missing a page a
 * check attaches to. Recording a baseline is a local step, so `--record-css-baseline` takes neither
 * `--skip-css` nor a cloud browser, and replacing a baseline needs `--adopt-css-baseline` on top of
 * it.
 */
export function parseArgs(argv) {
  const options = readSharedArgs(argv, FLAGS);

  const cloud = options.cloud ?? false;
  const cloudIntegration = options.cloudIntegration ?? '';
  const opItem = options.opItem ?? '';
  const openPages = options.openPages ?? false;
  const skipCss = options.skipCss ?? false;
  const recordCssBaseline = options.recordCssBaseline ?? false;
  const adoptCssBaseline = options.adoptCssBaseline ?? false;

  if (cloud && options.endpoint !== undefined) {
    throw new ArgumentError(
      '--endpoint names a CDP endpoint on this machine, which --cloud does not use',
    );
  }
  if (cloud && options.allowRemoteEndpoint) {
    throw new ArgumentError(
      '--allow-remote-endpoint is for a CDP endpoint; --cloud reaches Browserless',
    );
  }
  if (cloudIntegration && !cloud) {
    throw new ArgumentError(
      '--cloud-integration names a Browserless 1Password integration: pass --cloud with it',
    );
  }
  if (opItem && !cloud) {
    throw new ArgumentError('--op-item names a 1Password item: pass --cloud with it');
  }
  if (adoptCssBaseline && !recordCssBaseline) {
    throw new ArgumentError('--adopt-css-baseline needs --record-css-baseline');
  }
  if (recordCssBaseline && skipCss) {
    throw new ArgumentError(
      '--record-css-baseline records the stylesheet baselines --skip-css skips',
    );
  }
  if (recordCssBaseline && cloud) {
    throw new ArgumentError(
      '--record-css-baseline writes to this machine, which --cloud does not reach',
    );
  }

  const endpoint = options.endpoint ?? DEFAULT_ENDPOINT;
  let parsed;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new ArgumentError(`--endpoint is not a URL: ${endpoint}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ArgumentError(`--endpoint must be http or https: ${endpoint}`);
  }

  const allowRemoteEndpoint = options.allowRemoteEndpoint ?? false;
  if (!allowRemoteEndpoint && !LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw new ArgumentError(
      `--endpoint must be on this machine: ${endpoint}. Pass --allow-remote-endpoint to reach another host.`,
    );
  }

  return {
    endpoint,
    allowRemoteEndpoint,
    cloud,
    cloudIntegration,
    opItem,
    openPages,
    skipCss,
    targetMatch: options.targetMatch ?? '',
    rangeDays: options.rangeDays ?? DEFAULT_RANGE_DAYS,
    cssBaselineDir: options.cssBaselineDir ?? DEFAULT_BASELINE_DIR,
    recordCssBaseline,
    adoptCssBaseline,
    help: options.help,
  };
}

/**
 * Where each Magical entry the canary loads sits under `apps/magical/dist`, relative to the app.
 * tsup mirrors each source path under `dist`, so this is the entry's `src/` path with `.ts`
 * replaced by `.js`.
 */
export const MAGICAL_ENTRY_PATHS = {
  'calendar-poller': 'main/owners/calendar/calendar-poller.js',
  'calendar-recurrence': 'main/calendar-recurrence.js',
  'event-links': 'main/event-links.js',
  'tasks-poller': 'main/owners/tasks/tasks-poller.js',
};

/**
 * Loads one entry out of Magical's build, for the checks that drive a module of its own.
 *
 * The decoder has its own loader beside the calendar check; the poller, the expander, the
 * event-link readers and the Tasks poller are named here because only this driver runs them.
 */
export function loadMagicalEntry(entry) {
  const relative = MAGICAL_ENTRY_PATHS[entry];
  if (!relative) {
    throw new Error(`✗ Unknown Magical entry: ${entry}`);
  }
  try {
    return withElectronStubbed(() =>
      require(fileURLToPath(new URL(`../../apps/magical/dist/${relative}`, import.meta.url))),
    );
  } catch (err) {
    throw new Error(
      [
        `✗ Cannot load ${entry} from apps/magical/dist/${relative}`,
        '  Build the app first: pnpm --filter magical run build',
        `  ${err.message}`,
      ].join('\n'),
      { cause: err },
    );
  }
}

/**
 * Combines what each check returned into one outcome.
 *
 * `results` is one `{ name, exitCode, checks, reason }` per check. A check that failed is the
 * verdict worth acting on, so it outranks one that never ran: the exit code is 1 when any check
 * failed, 2 when none failed but one never reached a signed-in page, and 0 when every check
 * passed. `reason` names the state of the check that decided the exit code.
 */
export function combineResults(results) {
  const codes = results.map((result) => result.exitCode);
  const exitCode = codes.includes(1) ? 1 : codes.includes(2) ? 2 : 0;
  const decider = results.find((result) => result.exitCode === exitCode);

  return {
    exitCode,
    reason: exitCode === 0 ? 'passed' : decider.reason,
    results,
  };
}

/**
 * What a reader does about the browser a check could not use.
 *
 * A local browser is signed in by hand in that browser. A cloud session signs the test account in
 * through 1Password on each run, so the same sign-out has a different next step: fix the service
 * account or the login item and re-run.
 */
function browserWording(cloud) {
  return cloud
    ? {
        signIn: [
          '  The cloud run signs the test account in through 1Password on every run. Check that the',
          '  1Password service account is connected in Browserless and that its login item has',
          '  username, password and one-time-password fields, then re-run.',
        ],
        browser: 'the Browserless session',
        openPage: (pageHost) => [
          `  Pass --open-pages so the driver opens https://${pageHost}/ in the session, then re-run.`,
        ],
        unreachable: [
          '  Check BROWSERLESS_TOKEN is current, the 1Password integration is connected, and the account has units left.',
        ],
        socket: ['  Check the session in the Browserless dashboard, then re-run.'],
      }
    : {
        signIn: [],
        browser: 'the local browser',
        openPage: (pageHost) => [
          `  Pass --open-pages so the driver opens https://${pageHost}/, then re-run.`,
          `  Or open https://${pageHost}/ in the browser and sign in there.`,
        ],
        unreachable: [
          '  Start a Chrome or Chromium with --remote-debugging-port=9222 and a dedicated --user-data-dir, then sign it in as the test account, or run with --cloud.',
        ],
        socket: ['  Check that the browser behind the endpoint is still answering CDP.'],
      };
}

/**
 * The lines for one check that did not pass: what it found, and the next step that answers it.
 * Only the driver knows which page a check needed or which app source owns it.
 */
function checkLines({ name, reason, checks = [] }, { cloud = false } = {}) {
  const wording = CHECK_WORDING[name] ?? { pageHost: name, source: name };
  const steps = browserWording(cloud);
  const failed = checks.filter((check) => check.status === 'fail').length;

  switch (reason) {
    case 'auth-expired':
      return cloud
        ? [
            `✗ ${name} did not run: Google sent the Browserless session to sign in.`,
            ...steps.signIn,
          ]
        : [
            `✗ ${name} did not run: the test account session is signed out or expired.`,
            `  Sign in again at https://${wording.pageHost}/ in that browser, then re-run.`,
          ];
    case 'cdp-unreachable':
      return cloud
        ? [`✗ ${name} did not run: the Browserless browser did not answer.`, ...steps.unreachable]
        : [`✗ ${name} did not run: the CDP endpoint is not answering.`, ...steps.unreachable];
    case 'no-calendar-target':
    case 'no-mail-target':
      return [
        `✗ ${name} did not run: no ${wording.pageHost} page is open in ${steps.browser}.`,
        ...steps.openPage(wording.pageHost),
      ];
    case 'cloud-session-closed':
      return [
        `✗ ${name} did not run: the Browserless session ended before the check finished.`,
        '  The vendor ends long sessions; re-run, or check the session in the Browserless dashboard.',
      ];
    case 'cdp-socket':
      return [
        `✗ ${name} did not run: the CDP page socket never opened or stopped answering.`,
        ...steps.socket,
      ];
    case 'transport-error':
      return [
        `✗ ${name} did not run: a request made from the signed-in page never reached Google.`,
        ...steps.socket,
      ];
    case 'restricted':
      return [
        `✗ ${name} did not run: Google refused the request for this account rather than answering it.`,
        '  Check the test account\u2019s Workspace policy or Tasks access before reading anything as drift.',
      ];
    case 'rate-limited':
      return [
        `✗ ${name} did not run: Google rate-limited the request (HTTP 429).`,
        '  Wait a few minutes and re-run; nothing about the feed is known either way.',
      ];
    case 'page-not-ready':
      return [
        `✗ ${name} did not run: the ${wording.pageHost} page loaded but never finished populating.`,
        cloud
          ? '  Re-run; if it persists, check the session in the Browserless dashboard.'
          : `  Reload https://${wording.pageHost}/ in the browser, wait for it to populate, then re-run.`,
      ];
    case 'baseline-missing':
      return cloud
        ? [
            `✗ ${name} did not run: no CSS visual baseline is recorded on this machine.`,
            '  A cloud run carries no baselines: pass --skip-css, or record them here and run locally.',
          ]
        : [
            `✗ ${name} did not run: no CSS visual baseline is recorded on this machine.`,
            '  Look at the rendering, then record or adopt it with --record-css-baseline (add --adopt-css-baseline to replace one).',
          ];
    case 'record-refused':
      return [
        `✗ ${name} did not record: a baseline already exists at that path.`,
        '  Look at both images, then re-run with --adopt-css-baseline to replace it.',
      ];
    case 'failed':
      return [
        `✗ ${name} failed: ${failed} structural check(s) failed.`,
        `  The failing check names what moved; compare it with ${wording.source}.`,
      ];
    case 'drift':
      return [
        `✗ ${name} drifted: ${failed} rule check(s) failed.`,
        `  The failing check names what moved; compare it with ${wording.source}.`,
      ];
    case 'http-error':
    case 'json-parse':
      return [`✗ ${name} failed: the feed answer could not be read (${reason}).`];
    default:
      return [`✗ ${name} ended with reason "${reason}".`];
  }
}

/**
 * What the driver leaves a reader with once the checks have returned.
 *
 * `exitCode` is the combined code, unchanged: 0 passed, 1 a check failed, 2 a check never
 * reached a signed-in page. The headline counts what every check ran and skipped, since an
 * unseeded test account calendar or an empty inbox passes on the shape it did reach, and each check
 * gets its own line of the same counts so a skip can be traced to the feed that earned it. Each
 * check that did not pass then gets its own lines, so one failing feed and one signed-out feed
 * are both named.
 *
 * `cloud` says which browser the run used, because the same failure has a different next step on
 * each: a local browser is signed in in that browser, and a cloud session through 1Password.
 */
export function outcomeSummary({ exitCode, results = [] }, options = {}) {
  const all = results.flatMap((result) => result.checks ?? []);
  const skipped = all.filter((check) => check.status === 'skip').length;

  const headline =
    exitCode === 0
      ? `✓ Live canary checks passed: ${all.length} checks, ${skipped} skipped (exit ${exitCode}).`
      : exitCode === 1
        ? `✗ Live canary checks failed (exit ${exitCode}).`
        : `✗ Live canary checks did not run (exit ${exitCode}).`;

  const counts = results.map(({ name, exitCode: code, checks = [] }) => {
    const ownSkipped = checks.filter((check) => check.status === 'skip').length;
    return `  ${name}: ${checks.length} checks, ${ownSkipped} skipped${code === 0 ? '' : `, exit ${code}`}`;
  });

  const lines = [
    headline,
    ...counts,
    ...results
      .filter((result) => result.exitCode !== 0)
      .flatMap((result) => checkLines(result, options)),
  ];
  return {
    exitCode,
    stream: exitCode === 0 ? 'log' : 'error',
    lines: [...new Set(lines)],
  };
}

/**
 * The step that opens the pages this run needs, when the caller asked for it.
 *
 * A cloud session starts with no tabs at all, and a local browser has only what a person left open,
 * so both paths open what is missing the same way: create the page, wait for it to load, and leave
 * a page that is already there alone.
 */
function openPagesFor({ cloud, options, log, logError }) {
  if (!options.openPages) return undefined;
  return async () => {
    if (cloud) {
      await cloud.openPages({ pages: SIGNED_IN_PAGES, log, logError });
      return;
    }
    await openLocalPages({ endpoint: options.endpoint, pages: SIGNED_IN_PAGES, log, logError });
  };
}

/** Prints the outcome and returns the exit code to leave with. */
export function reportOutcome(result, { log = () => {}, logError = () => {}, ...options } = {}) {
  const { exitCode, stream, lines } = outcomeSummary(result, options);
  const write = stream === 'log' ? log : logError;
  for (const line of lines) write(line);
  return exitCode;
}

/**
 * Keeps the first answer one transport gives, so every check reading that feed asks once.
 *
 * Three checks read the calendar sync feed: the wire check, the recurrence expansion and the
 * invitation shapes. They read one feed, so the later two reuse what the page said the first
 * time rather than asking Google again and reading a different moment.
 */
export function sharedAnswerTransport(transport) {
  let answer = null;
  return async (request) => {
    answer ??= transport(request);
    return answer;
  };
}

/**
 * The name of whichever page is in front, so it can be put back after a CSS check moves it.
 *
 * A CSS check brings its page to the front so the layout follows the fixed viewport metrics, and
 * the browser's active tab is part of the state the run hands back. Neither session is attached
 * until it answers, so a page with no target is simply skipped; `null` means neither page was in
 * front and nothing is put back.
 */
export async function frontPageName(pages) {
  for (const [name, session] of Object.entries(pages)) {
    const reply = await session.send('Runtime.evaluate', {
      expression: 'document.visibilityState',
      returnByValue: true,
    });
    if (reply.transportError) continue;
    if (reply.result?.result?.value === 'visible') return name;
  }
  return null;
}

/**
 * Runs every check against one browser and reports the combined outcome.
 *
 * Exported separately from `main` so tests can hand it the app modules and a stub endpoint without
 * built apps. `connector` reaches the browser a different way, which is how a cloud session is
 * driven, `signIn` runs before anything else so a cloud session starts signed in, and `openPages`
 * runs before the checks to open the pages the browser does not have. The checks that read the
 * sync feed share one read of it, and the checks that drive a module on the calendar page share
 * one connection to that page, so a run asks Google each question once and prints one attach per
 * page.
 *
 * Each CSS check brings its page to the front so its layout follows the fixed viewport metrics;
 * whichever page was in front beforehand is put back at the end. On a difference from a baseline
 * the fresh crop is handed to `writeCurrent`, which the CLI points at the baseline directory.
 * `skipCss` leaves both stylesheet checks out of the run, which is how a machine without the
 * baselines runs everything else. `cloud` only words the summary, naming the next step for the
 * browser this run used.
 */
export async function runLiveChecks({
  endpoint,
  targetMatch = '',
  rangeDays = DEFAULT_RANGE_DAYS,
  cssBaselineDir = DEFAULT_BASELINE_DIR,
  writeCurrent = () => {},
  skipCss = false,
  connector,
  signIn,
  openPages,
  sessionEnded,
  cloud = false,
  decoder,
  poller,
  calendarPoller,
  recurrence,
  links,
  tasks,
  magimailCss,
  magicalCss,
  log = () => {},
  logError = () => {},
}) {
  if (signIn) await signIn();
  if (openPages) await openPages();

  const calendarPage = createCalendarPageSession({ endpoint, targetMatch, connector });
  const mailPage = createPageSession({
    endpoint,
    targetMatch,
    connector,
    pageHost: 'mail.google.com',
    noTargetReason: 'no-mail-target',
  });
  const syncFeed = sharedAnswerTransport(createCdpTransport({ endpoint, targetMatch, connector }));

  let results;
  try {
    const calendarSync = await runWireCanary({
      transport: syncFeed,
      decoder,
      rangeDays,
      log,
      logError,
    });
    const pollerCanary = await runCalendarPollerCanary({
      session: calendarPage,
      poller: calendarPoller,
      decoder,
      rangeDays,
      log,
      logError,
    });
    const recurrenceCanary = await runRecurrenceCanary({
      transport: syncFeed,
      decoder,
      recurrence,
      rangeDays,
      log,
      logError,
    });
    const invitesCanary = await runInvitesCanary({
      transport: syncFeed,
      decoder,
      links,
      rangeDays,
      log,
      logError,
    });
    const tasksCanary = await runTasksCanary({ session: calendarPage, tasks, log, logError });
    const gmailAtom = await runAtomCanary({
      transport: createAtomTransport({ endpoint, targetMatch, connector }),
      poller,
      log,
      logError,
    });
    const gmailCategories = await runCategoriesCanary({
      transport: createCategoryTransport({ endpoint, targetMatch, connector }),
      poller,
      log,
      logError,
    });

    let magimailCssResult = null;
    let magicalCssResult = null;
    if (!skipCss) {
      const cssPages = { 'magimail-css': mailPage, 'magical-css': calendarPage };
      const frontPage = await frontPageName(cssPages);
      magimailCssResult = await runMagimailCssCheck({
        session: mailPage,
        css: magimailCss,
        baselineDir: cssBaselineDir,
        writeCurrent,
        log,
        logError,
      });
      magicalCssResult = await runMagicalCssCheck({
        session: calendarPage,
        css: magicalCss,
        baselineDir: cssBaselineDir,
        writeCurrent,
        log,
        logError,
      });
      if (frontPage) await cssPages[frontPage].send('Page.bringToFront', {});
    }

    results = [
      { name: 'calendar-sync', ...calendarSync },
      { name: 'calendar-poller', ...pollerCanary },
      { name: 'calendar-recurrence', ...recurrenceCanary },
      { name: 'calendar-invites', ...invitesCanary },
      { name: 'calendar-tasks', ...tasksCanary },
      { name: 'gmail-atom', ...gmailAtom },
      { name: 'gmail-categories', ...gmailCategories },
      ...(magimailCssResult ? [{ name: 'magimail-css', ...magimailCssResult }] : []),
      ...(magicalCssResult ? [{ name: 'magical-css', ...magicalCssResult }] : []),
    ];
  } finally {
    calendarPage.close();
    mailPage.close();
  }

  // A cloud session the vendor ended takes its pages with it, so a page command fails as
  // `cdp-socket`. Reporting the ended session is what tells a reader to re-run or move to a plan
  // with a longer cap, rather than to look for a socket the browser never answered.
  if (sessionEnded?.()) {
    results = results.map((entry) =>
      entry.reason === 'cdp-socket' ? { ...entry, reason: 'cloud-session-closed' } : entry,
    );
  }

  const result = combineResults(results);
  reportOutcome(result, { log, logError, cloud });
  return result;
}

/**
 * Records the CSS visual baselines on this machine, refusing to replace one unless `adopt` is set.
 *
 * Run only on purpose: a baseline is the previous rendering someone looked at, and replacing it to
 * clear a difference removes the only evidence the difference mattered. The `RECORDED` note beside
 * the images says when they were taken; nothing about the account is written into it.
 */
export async function recordCssBaselines({
  endpoint,
  targetMatch = '',
  baselineDir = DEFAULT_BASELINE_DIR,
  adopt = false,
  magimailCss,
  magicalCss,
  log = () => {},
  logError = () => {},
}) {
  const targets = [
    {
      name: 'magimail-css',
      pageHost: 'mail.google.com',
      noTargetReason: 'no-mail-target',
      record: (session) =>
        recordMagimailCssBaselines({
          session,
          css: magimailCss,
          baselineDir,
          adopt,
          log,
          logError,
        }),
    },
    {
      name: 'magical-css',
      pageHost: 'calendar.google.com',
      noTargetReason: 'no-calendar-target',
      record: (session) =>
        recordMagicalCssBaselines({ session, css: magicalCss, baselineDir, adopt, log, logError }),
    },
  ];

  log(`\nRecording CSS visual baselines in ${baselineDir}`);
  const results = [];
  const written = [];
  const sessions = {};
  for (const target of targets) {
    sessions[target.name] = createPageSession({
      endpoint,
      targetMatch,
      pageHost: target.pageHost,
      noTargetReason: target.noTargetReason,
    });
  }
  const frontPage = await frontPageName(sessions);

  try {
    for (const target of targets) {
      const result = await target.record(sessions[target.name]);
      results.push({ name: target.name, ...result });
      written.push(...(result.written ?? []));
    }
    if (frontPage) await sessions[frontPage].send('Page.bringToFront', {});
  } finally {
    for (const session of Object.values(sessions)) session.close();
  }

  const combined = combineResults(results);
  const lines = [];
  if (written.length > 0) {
    const note = path.join(baselineDir, 'RECORDED');
    const text = [
      `Recorded ${new Date().toISOString().slice(0, 10)} by tools/canary/run.mjs --record-css-baseline`,
      ...written.map((entry) => `${entry.name}.png\t${entry.description}\t${entry.bytes} bytes`),
    ].join('\n');
    try {
      fs.writeFileSync(note, `${text}\n`);
      lines.push(
        `✓ Recorded ${written.length} CSS baseline crop(s); the note beside them is ${note}.`,
      );
    } catch (err) {
      lines.push(`✗ Could not write ${note}: ${err.message}`);
    }
    lines.push(
      '  Look at every image once before trusting a pass: a baseline taken while a rule was broken still looks calm.',
    );
  }
  for (const result of results) {
    if (result.exitCode !== 0) lines.push(...checkLines(result));
  }
  for (const line of [...new Set(lines)]) {
    if (combined.exitCode === 0) log(line);
    else logError(line);
  }
  return { ...combined, written };
}

/**
 * The CLI: parse, load the app modules, run the checks, exit with the combined code.
 *
 * Both writers are redacted before anything reaches them, on every run. The Browserless token is
 * a browser the test account is signed in to, and a page or a socket can quote a URL back at
 * the driver, so the token never has a path to the console or a job summary.
 */
export async function main(
  argv = process.argv.slice(2),
  {
    log: write = (...args) => console.log(...args),
    logError: writeError = (...args) => console.error(...args),
    env = process.env,
  } = {},
) {
  const token = env[BROWSERLESS_TOKEN_ENV] ?? '';
  const redact = createRedactor(token);
  const log = redactingWriter(write, redact);
  const logError = redactingWriter(writeError, redact);

  let options;
  try {
    options = parseArgs(argv);
  } catch (err) {
    if (!(err instanceof ArgumentError)) throw err;
    logError(`✗ ${err.message}`);
    logError(USAGE);
    return 1;
  }
  if (options.help) {
    log(USAGE);
    return 0;
  }

  if (options.recordCssBaseline) {
    let magimailCss;
    let magicalCss;
    try {
      magimailCss = loadMagimailCss();
      magicalCss = loadMagicalCss();
    } catch (err) {
      logError(err.message);
      return 1;
    }
    const result = await recordCssBaselines({
      endpoint: options.endpoint,
      targetMatch: options.targetMatch,
      baselineDir: options.cssBaselineDir,
      adopt: options.adoptCssBaseline,
      magimailCss,
      magicalCss,
      log,
      logError,
    });
    return result.exitCode;
  }

  let cloud = null;
  if (options.cloud) {
    if (!token) {
      logError(
        `✗ ${BROWSERLESS_TOKEN_ENV} is not set. Export the Browserless API token before a cloud run.`,
      );
      return 1;
    }
    const integrationId = options.cloudIntegration || (env[BROWSERLESS_INTEGRATION_ENV] ?? '');
    const opItem = options.opItem || (env[CANARY_OP_ITEM_ENV] ?? '');
    if (!integrationId) {
      logError(
        `✗ ${BROWSERLESS_INTEGRATION_ENV} is not set. Name the 1Password integration with --cloud-integration or export ${BROWSERLESS_INTEGRATION_ENV}.`,
      );
      return 1;
    }
    if (!opItem) {
      logError(
        `✗ ${CANARY_OP_ITEM_ENV} is not set. Name the test account's 1Password item with --op-item or export ${CANARY_OP_ITEM_ENV}.`,
      );
      return 1;
    }
    try {
      cloud = createCloudConnector({
        url: buildCloudUrl({ token, integrationId }),
        opItem,
        targetMatch: options.targetMatch,
        log,
        logError,
      });
    } catch (err) {
      if (!(err instanceof ArgumentError)) throw err;
      logError(`✗ ${err.message}`);
      return 1;
    }
  }

  let decoder;
  let poller;
  let calendarPoller;
  let recurrence;
  let links;
  let tasks;
  let magimailCss;
  let magicalCss;
  try {
    decoder = loadCalendarDecoder();
    poller = loadAtomPoller();
    calendarPoller = loadMagicalEntry('calendar-poller');
    recurrence = loadMagicalEntry('calendar-recurrence');
    links = loadMagicalEntry('event-links');
    tasks = loadMagicalEntry('tasks-poller');
    if (!options.skipCss) {
      magimailCss = loadMagimailCss();
      magicalCss = loadMagicalCss();
    }
  } catch (err) {
    logError(err.message);
    return 1;
  }

  try {
    const result = await runLiveChecks({
      ...options,
      writeCurrent: (file, buffer) => fs.writeFileSync(file, buffer),
      connector: cloud?.connectToPage,
      signIn: cloud ? () => cloud.signIn({ log, logError }) : undefined,
      openPages: openPagesFor({ cloud, options, log, logError }),
      sessionEnded: cloud?.sessionEnded,
      decoder,
      poller,
      calendarPoller,
      recurrence,
      links,
      tasks,
      magimailCss,
      magicalCss,
      log,
      logError,
    });
    return result.exitCode;
  } catch (err) {
    logError(`\n✗ Live canary checks could not run: ${err.message}`);
    return 1;
  } finally {
    // Ends the vendor's session now: a browser left open holds a concurrency slot for the rest of
    // the plan's session cap.
    await cloud?.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Sets the code rather than exiting, so output written to a pipe is flushed before the
  // process ends.
  main().then((code) => {
    process.exitCode = code;
  });
}
