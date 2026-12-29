#!/usr/bin/env node
/**
 * run.mjs
 *
 * The live canary's entry point on a headless Linux box. It connects to the Chromium started by
 * `tools/canary-box/compose.yaml` over CDP and runs the checks against that browser's signed-in
 * burner account: the calendar sync feed, Magical's own calendar poller, the recurrence expander,
 * the invitation and link shapes, the Tasks Sync read, the Gmail Atom feed, its category sub-feeds,
 * and the two injected-stylesheet checks that compare live computed styles and cropped regions
 * with the baselines kept outside the repo. The checks and the verdicts belong to the modules in
 * `tools/canary/`; this driver supplies the endpoint, runs them, and turns what they returned into
 * the next step to take on the box.
 *
 * The feeds stay in memory and nothing is signed in here. A signed-out or expired session is
 * reported for a person to fix over the container's web VNC. "Start and stop", "First-time burner
 * sign-in" and "Re-authenticating" in `docs/developer-guidelines/canary-box.md` are the procedure.
 * `--record-css-baseline` is the one deliberate step that writes anything, and it only writes the
 * cropped regions of the page into the baseline directory on the box.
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
} from '../canary/calendar-sync.mjs';
import { createAtomTransport, loadAtomPoller, runAtomCanary } from '../canary/gmail-atom.mjs';
import { runCalendarPollerCanary } from '../canary/calendar-poller.mjs';
import { runRecurrenceCanary } from '../canary/calendar-recurrence.mjs';
import { runInvitesCanary } from '../canary/calendar-invites.mjs';
import { runTasksCanary } from '../canary/calendar-tasks.mjs';
import { createCategoryTransport, runCategoriesCanary } from '../canary/gmail-categories.mjs';
import {
  loadMagimailCss,
  recordMagimailCssBaselines,
  runMagimailCssCheck,
} from '../canary/magimail-css.mjs';
import {
  loadMagicalCss,
  recordMagicalCssBaselines,
  runMagicalCssCheck,
} from '../canary/magical-css.mjs';
import { DEFAULT_BASELINE_DIR } from '../canary/css-visual.mjs';
import {
  BROWSERLESS_TOKEN_ENV,
  buildCloudUrl,
  createCloudConnector,
  createRedactor,
  redactingWriter,
} from './browserless.mjs';

const require = createRequire(import.meta.url);

/** The loopback port `tools/canary-box/compose.yaml` publishes CDP on. */
export const DEFAULT_ENDPOINT = 'http://127.0.0.1:9222';

/** Hosts that answer on the machine the driver runs on. */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** What each check needs on the box, since a check cannot know where its account signs in. */
const CHECK_WORDING = {
  'calendar-sync': {
    pageHost: 'calendar.google.com',
    source: 'apps/magical/src/calendar-decoder.ts',
  },
  'calendar-poller': {
    pageHost: 'calendar.google.com',
    source: 'apps/magical/src/calendar-poller.ts',
  },
  'calendar-recurrence': {
    pageHost: 'calendar.google.com',
    source: 'apps/magical/src/calendar-recurrence.ts',
  },
  'calendar-invites': {
    pageHost: 'calendar.google.com',
    source: 'apps/magical/src/calendar-decoder.ts',
  },
  'calendar-tasks': {
    pageHost: 'calendar.google.com',
    source: 'apps/magical/src/tasks-decoder.ts',
  },
  'gmail-atom': {
    pageHost: 'mail.google.com',
    source: 'apps/magimail/src/atom-poller.ts',
  },
  'gmail-categories': {
    pageHost: 'mail.google.com',
    source: 'apps/magimail/src/atom-poller.ts',
  },
  'magimail-css': {
    pageHost: 'mail.google.com',
    source: 'apps/magimail/src/css.ts',
  },
  'magical-css': {
    pageHost: 'calendar.google.com',
    source: 'apps/magical/src/calendar-css.ts',
  },
};

export const USAGE = `Usage: node tools/canary-box/run.mjs [options]

Runs the calendar, Tasks, Gmail feed and injected-stylesheet checks over CDP against the
canary container's Chromium, or against a Browserless cloud browser.

Options:
  --endpoint <url>            CDP endpoint the container publishes (default: ${DEFAULT_ENDPOINT})
  --allow-remote-endpoint     Permit an endpoint that is not on this machine
  --cloud                     Use a Browserless cloud browser instead of the container
  --cloud-profile <name>      Browserless authenticated profile to restore (with --cloud)
  --open-pages                Open the calendar and mail pages in the cloud session first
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
  'cloud-profile': { key: 'cloudProfile' },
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
 * `--open-pages` and `--cloud-profile` belong to that browser: the container opens its own two
 * tabs, and only a fresh cloud session has none.
 */
export function parseArgs(argv) {
  const options = readSharedArgs(argv, FLAGS);

  const cloud = options.cloud ?? false;
  const cloudProfile = options.cloudProfile ?? '';
  const openPages = options.openPages ?? false;
  const skipCss = options.skipCss ?? false;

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
  if (cloudProfile && !cloud) {
    throw new ArgumentError('--cloud-profile names a Browserless profile: pass --cloud with it');
  }
  if (openPages && !cloud) {
    throw new ArgumentError(
      '--open-pages opens the pages in the cloud session: pass --cloud with it',
    );
  }
  if (cloud && options.recordCssBaseline) {
    throw new ArgumentError(
      '--record-css-baseline records this machine’s Chromium, so it cannot run against --cloud',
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

  const recordCssBaseline = options.recordCssBaseline ?? false;
  const adoptCssBaseline = options.adoptCssBaseline ?? false;
  if (adoptCssBaseline && !recordCssBaseline) {
    throw new ArgumentError('--adopt-css-baseline needs --record-css-baseline');
  }

  return {
    endpoint,
    allowRemoteEndpoint,
    cloud,
    cloudProfile,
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
 * Loads one entry out of Magical's build, for the checks that drive a module of its own.
 *
 * The decoder has its own loader beside the calendar check; the poller, the expander, the
 * event-link readers and the Tasks poller are named here because only this driver runs them.
 */
export function loadMagicalEntry(entry) {
  try {
    return withElectronStubbed(() =>
      require(fileURLToPath(new URL(`../../apps/magical/dist/${entry}.js`, import.meta.url))),
    );
  } catch (err) {
    throw new Error(
      [
        `✗ Cannot load ${entry} from apps/magical/dist/${entry}.js`,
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
 * On the box a person signs in over the container's web VNC; on the cloud the same sign-in is
 * made in a local browser and captured into the Browserless profile, so the two runs give
 * different instructions for the same reason.
 */
function browserWording(cloud, profile) {
  const refresh = profile
    ? `browserless profile refresh --name ${profile}`
    : 'browserless profile refresh --name <profile>';
  return cloud
    ? {
        signIn: [
          '  Sign in again as the burner in your local browser, then run:',
          `    ${refresh}`,
        ],
        browser: 'the Browserless session',
        openPage: (pageHost) => [
          `  Pass --open-pages so the driver opens https://${pageHost}/ in the session, then re-run.`,
        ],
        unreachable: [
          '  Check BROWSERLESS_TOKEN is current, the account has units left, and the profile exists.',
        ],
        socket: [
          '  Check the session in the Browserless dashboard, then re-run.',
          `  For a signed-out burner, sign in locally and run: ${refresh}`,
        ],
      }
    : {
        signIn: [],
        browser: "the container's browser",
        openPage: (pageHost) => [
          `  Open https://${pageHost}/ in it over the web VNC and sign in, then re-run.`,
        ],
        unreachable: [
          '  Start the container: docker compose -f tools/canary-box/compose.yaml up -d',
        ],
        socket: [
          '  Check the container and its relay: docker compose -f tools/canary-box/compose.yaml ps',
        ],
      };
}

/**
 * The lines for one check that did not pass: what it found, and the next step that answers it.
 * Only the driver knows which page a check needed or which app source owns it.
 */
function checkLines({ name, reason, checks = [] }, { cloud = false, profile = '' } = {}) {
  const wording = CHECK_WORDING[name] ?? { pageHost: name, source: name };
  const steps = browserWording(cloud, profile);
  const failed = checks.filter((check) => check.status === 'fail').length;
  const where = cloud ? 'the Browserless session' : "the container's web VNC";

  switch (reason) {
    case 'auth-expired':
      return cloud
        ? [
            `✗ ${name} did not run: the burner session in the Browserless profile is signed out or expired.`,
            ...steps.signIn,
          ]
        : [
            `✗ ${name} did not run: the burner session is signed out or expired.`,
            `  Sign in again at https://${wording.pageHost}/ over ${where}, then re-run.`,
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
        '  A free-plan session is capped at 2 minutes; re-run, or move to a plan with a longer one.',
        ...steps.signIn,
      ];
    case 'cdp-socket':
      return [
        `✗ ${name} did not run: the CDP page socket never opened or stopped answering.`,
        ...steps.socket,
      ];
    case 'restricted':
      return [
        `✗ ${name} did not run: Google refused the request for this account rather than answering it.`,
        '  Check the burner account\u2019s Workspace policy or Tasks access before reading anything as drift.',
      ];
    case 'rate-limited':
      return [
        `✗ ${name} did not run: Google rate-limited the request (HTTP 429).`,
        '  Wait a few minutes and re-run; nothing about the feed is known either way.',
      ];
    case 'transport-error':
      return [
        `✗ ${name} did not run: a request made from the signed-in page never reached Google.`,
        ...steps.socket,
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
    case 'baseline-missing':
      return [
        `✗ ${name} did not run: no CSS visual baseline is recorded on this machine.`,
        '  Look at the rendering, then record or adopt it with --record-css-baseline (add --adopt-css-baseline to replace one).',
      ];
    case 'page-not-ready':
      return cloud
        ? [
            `✗ ${name} did not run: the ${wording.pageHost} page in the Browserless session is not showing a loaded, signed-in view.`,
            ...steps.signIn,
          ]
        : [
            `✗ ${name} did not run: the ${wording.pageHost} page is not showing a loaded, signed-in view.`,
            `  Wait for the page to load, or sign in again at https://${wording.pageHost}/ over ${where}.`,
          ];
    case 'record-refused':
      return [
        `✗ ${name} did not record: a baseline already exists at that path.`,
        '  Look at both images, then re-run with --adopt-css-baseline to replace it.',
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
 * unseeded burner calendar or an empty inbox passes on the shape it did reach, and each check
 * gets its own line of the same counts so a skip can be traced to the feed that earned it. Each
 * check that did not pass then gets its own lines, so one failing feed and one signed-out feed
 * are both named.
 *
 * `cloud` and `profile` say which browser the run used, because the same failure has a different
 * next step on each: the box is signed in over its web VNC, and the cloud profile in a local
 * browser.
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
 * the container's active tab is part of the state the run hands back. Neither session is attached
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
 * A stylesheet check a run left out, reported as skipped rather than omitted.
 *
 * `--skip-css` is for a run whose browser is not the machine the baselines were recorded on: a
 * crop is a property of that machine's Chromium and viewport, so comparing a cloud browser with
 * it would report drift that is not in the app. Naming the check keeps the count honest.
 */
function skippedCssResult(name) {
  return {
    name,
    exitCode: 0,
    reason: 'skipped',
    checks: [
      {
        name: 'injected stylesheet',
        status: 'skip',
        detail:
          '--skip-css: the crops compare with baselines recorded on one machine, not in the repo',
      },
    ],
  };
}

/**
 * Runs every check against a CDP endpoint and reports the combined outcome.
 *
 * Exported separately from `main` so tests can hand it the app modules and a stub endpoint without
 * built apps. The checks that read the sync feed share one read of it, and the two that drive a
 * module on the calendar page share one connection to that page, so a run asks Google each
 * question once and prints one attach per page.
 *
 * Each CSS check brings its page to the front so its layout follows the fixed viewport metrics;
 * whichever page was in front beforehand is put back at the end. On a difference from a baseline
 * the fresh crop is handed to `writeCurrent`, which the CLI points at the baseline directory.
 *
 * `connector` reaches the browser a different way, which is how a cloud session is driven, and
 * `openPages` runs before the checks to open the pages a fresh session has none of. `skipCss`
 * leaves the two injected-stylesheet checks out, reporting them as skipped: their crops are
 * compared with baselines recorded on one machine's Chromium and are not in the repo. `cloud` and
 * `profile` only word the summary, naming the next step for the browser this run used.
 */
export async function runLiveChecks({
  endpoint,
  targetMatch = '',
  rangeDays = DEFAULT_RANGE_DAYS,
  cssBaselineDir = DEFAULT_BASELINE_DIR,
  writeCurrent = () => {},
  connector,
  openPages,
  sessionEnded,
  skipCss = false,
  cloud = false,
  profile = '',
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
    if (openPages) await openPages();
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

    let magimailCssResult;
    let magicalCssResult;
    if (skipCss) {
      log(
        '⊘ Skipping the two injected-stylesheet checks: their crops compare with baselines recorded on one machine’s Chromium.',
      );
      magimailCssResult = skippedCssResult('magimail-css');
      magicalCssResult = skippedCssResult('magical-css');
    } else {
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
      { name: 'magimail-css', ...magimailCssResult },
      { name: 'magical-css', ...magicalCssResult },
    ];
  } finally {
    calendarPage.close();
    mailPage.close();
  }

  // A cloud session the vendor ended takes its pages with it, so a page command fails as
  // `cdp-socket`. Reporting the ended session is what tells a reader to re-run or move to a plan
  // with a longer cap, rather than to look for a stuck relay behind a local port.
  if (sessionEnded?.()) {
    results = results.map((entry) =>
      entry.reason === 'cdp-socket' ? { ...entry, reason: 'cloud-session-closed' } : entry,
    );
  }

  const result = combineResults(results);
  reportOutcome(result, { log, logError, cloud, profile });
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
      `Recorded ${new Date().toISOString().slice(0, 10)} by tools/canary-box/run.mjs --record-css-baseline`,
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
 * a browser the burner account is signed in to, and a page or a socket can quote a URL back at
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

  let cloud = null;
  if (options.cloud) {
    if (!token) {
      logError(
        `✗ ${BROWSERLESS_TOKEN_ENV} is not set. Export the Browserless API token before a cloud run.`,
      );
      return 1;
    }
    try {
      cloud = createCloudConnector({
        url: buildCloudUrl({ token, profile: options.cloudProfile }),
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
    magimailCss = loadMagimailCss();
    magicalCss = loadMagicalCss();
  } catch (err) {
    logError(err.message);
    return 1;
  }

  try {
    const result = await runLiveChecks({
      endpoint: options.endpoint,
      targetMatch: options.targetMatch,
      rangeDays: options.rangeDays,
      cssBaselineDir: options.cssBaselineDir,
      writeCurrent: (file, buffer) => fs.writeFileSync(file, buffer),
      connector: cloud?.connectToPage,
      openPages: cloud && options.openPages ? () => cloud.openPages({ log, logError }) : undefined,
      sessionEnded: cloud?.sessionEnded,
      skipCss: options.skipCss,
      cloud: options.cloud,
      profile: options.cloudProfile,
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
