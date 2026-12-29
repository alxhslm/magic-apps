#!/usr/bin/env node
/**
 * run.mjs
 *
 * The live canary's entry point: it runs two checks against one signed-in browser: the calendar
 * wire check in `tools/canary/checks/calendar-sync.mjs` and the Gmail Atom feed check in
 * `tools/canary/checks/gmail-atom.mjs`. The browser is either a Browserless cloud session, which
 * signs the burner in fresh through 1Password on every run, or a local Chromium the caller
 * started and pointed `--endpoint` at. The checks and the verdicts belong to those modules; this
 * driver opens the browser, runs both, and turns what they returned into the next step to take
 * there.
 *
 * The feeds stay in memory and no credential is read here: the cloud sign-in resolves fields
 * inside Browserless and a local browser is signed in by the person who started it. A signed-out
 * or expired session is reported for a person to fix. "Cloud browser" and "Signing in to a cloud
 * run" in `docs/developer-guidelines/canaries.md` are the procedure, and `--open-pages` opens the
 * pages either browser is missing.
 */
import { URL, pathToFileURL } from 'node:url';
import {
  ArgumentError,
  DEFAULT_RANGE_DAYS,
  createCdpTransport,
  loadCalendarDecoder,
  parseArgs as readSharedArgs,
  parsePositiveInt,
  runWireCanary,
} from './checks/calendar-sync.mjs';
import { createAtomTransport, loadAtomPoller, runAtomCanary } from './checks/gmail-atom.mjs';
import {
  BROWSERLESS_INTEGRATION_ENV,
  BROWSERLESS_TOKEN_ENV,
  CANARY_OP_ITEM_ENV,
  buildCloudUrl,
  createCloudConnector,
  createRedactor,
  redactingWriter,
} from './browserless.mjs';
import { openLocalPages } from './local-browser.mjs';

/** The loopback port a local Chromium publishes CDP on by default. */
export const DEFAULT_ENDPOINT = 'http://127.0.0.1:9222';

/** The pages every check attaches to, which a browser the driver opens them in may have none of. */
export const SIGNED_IN_PAGES = ['https://calendar.google.com/', 'https://mail.google.com/'];

/** Hosts that answer on the machine the driver runs on. */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** What each check needs, since a check cannot know where its account signs in. */
const CHECK_WORDING = {
  'calendar-sync': {
    pageHost: 'calendar.google.com',
    source: 'apps/magical/src/calendar-decoder.ts',
  },
  'gmail-atom': {
    pageHost: 'mail.google.com',
    source: 'apps/magimail/src/atom-poller.ts',
  },
};

export const USAGE = `Usage: node tools/canary/run.mjs [options]

Runs the calendar wire check and the Gmail Atom feed check over CDP against a local
Chrome or Chromium, or against a Browserless cloud browser.

Options:
  --endpoint <url>            CDP endpoint a local browser publishes (default: ${DEFAULT_ENDPOINT})
  --allow-remote-endpoint     Permit an endpoint that is not on this machine
  --cloud                     Use a Browserless cloud browser instead of a local browser
  --cloud-integration <id>    1Password integration for the cloud sign-in (or ${BROWSERLESS_INTEGRATION_ENV})
  --op-item <vault/item>      Burner's 1Password item for the cloud sign-in (or ${CANARY_OP_ITEM_ENV})
  --open-pages                Open the calendar and mail pages the browser does not have
  --target <match>            Filter the page target by a substring of its title
  --range <days>              Event range in days to fetch (default: ${DEFAULT_RANGE_DAYS})
  --help, -h                  Show this help message`;

const FLAGS = {
  endpoint: { key: 'endpoint' },
  'allow-remote-endpoint': { key: 'allowRemoteEndpoint', takesValue: false },
  cloud: { key: 'cloud', takesValue: false },
  'cloud-integration': { key: 'cloudIntegration' },
  'op-item': { key: 'opItem' },
  'open-pages': { key: 'openPages', takesValue: false },
  target: { key: 'targetMatch' },
  range: { key: 'rangeDays', read: parsePositiveInt },
};

/**
 * Reads the driver's command line, refusing anything it would have to guess at.
 *
 * A CDP endpoint hands over the signed-in browser, so the driver opens one only where it runs
 * unless the caller passes `--allow-remote-endpoint`. `--cloud` reaches the Browserless browser
 * instead, which is remote by definition and authorised by its token, so it takes neither flag.
 * `--cloud-integration` and `--op-item` belong to that browser: a local browser is signed in by
 * the person who started it. `--open-pages` applies to both, since either may be missing a page a
 * check attaches to.
 */
export function parseArgs(argv) {
  const options = readSharedArgs(argv, FLAGS);

  const cloud = options.cloud ?? false;
  const cloudIntegration = options.cloudIntegration ?? '';
  const opItem = options.opItem ?? '';
  const openPages = options.openPages ?? false;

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
    targetMatch: options.targetMatch ?? '',
    rangeDays: options.rangeDays ?? DEFAULT_RANGE_DAYS,
    help: options.help,
  };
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
 * A local Chromium is signed in by hand in that browser. A cloud session signs the burner in
 * through 1Password on each run, so the same sign-out has a different next step: fix the
 * service account or the login item and re-run.
 */
function browserWording(cloud) {
  return cloud
    ? {
        signIn: [
          '  The cloud run signs the burner in through 1Password on every run. Check that the',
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
          '  Start a Chrome or Chromium with --remote-debugging-port=9222 and a dedicated --user-data-dir, then sign it in as the burner, or run with --cloud.',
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
            `✗ ${name} did not run: the burner session is signed out or expired.`,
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
    case 'failed':
      return [
        `✗ ${name} failed: ${failed} structural check(s) failed.`,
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
 * reached a signed-in page. The passed line names how many checks each feed ran and skipped,
 * since an unseeded burner calendar or an empty inbox passes on the shape it did reach. Each
 * check that did not pass gets its own lines, so one failing feed and one signed-out feed are
 * both named.
 *
 * `cloud` says which browser the run used, because the same failure has a different next step on
 * each: a local Chromium is signed in in that browser, and a cloud session through 1Password.
 */
export function outcomeSummary({ exitCode, results = [] }, options = {}) {
  const counts = results
    .map(({ name, exitCode: code, checks = [] }) => {
      const skipped = checks.filter((check) => check.status === 'skip').length;
      return `${name}: ${checks.length} checks, ${skipped} skipped${code === 0 ? '' : `, exit ${code}`}`;
    })
    .join('; ');

  const headline =
    exitCode === 0
      ? `✓ Live wire checks passed (${counts}, exit ${exitCode}).`
      : exitCode === 1
        ? `✗ Live wire checks failed (exit ${exitCode}).`
        : `✗ Live wire checks did not run (exit ${exitCode}).`;

  const lines = [
    headline,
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
 * Runs both checks against one browser and reports the combined outcome.
 *
 * Exported separately from `main` so tests can hand it a decoder, a poller and a stub endpoint
 * without built apps. `connector` reaches the browser a different way, which is how a cloud
 * session is driven, `signIn` runs before anything else so a cloud session starts signed in, and
 * `openPages` runs before the checks to open the pages the browser does not have. `cloud` only
 * words the summary, naming the next step for the browser this run used.
 */
export async function runLiveChecks({
  endpoint,
  targetMatch = '',
  rangeDays = DEFAULT_RANGE_DAYS,
  connector,
  signIn,
  openPages,
  sessionEnded,
  cloud = false,
  decoder,
  poller,
  log = () => {},
  logError = () => {},
}) {
  if (signIn) await signIn();
  if (openPages) await openPages();

  const calendarSync = await runWireCanary({
    transport: createCdpTransport({ endpoint, targetMatch, connector }),
    decoder,
    rangeDays,
    log,
    logError,
  });
  const gmailAtom = await runAtomCanary({
    transport: createAtomTransport({ endpoint, targetMatch, connector }),
    poller,
    log,
    logError,
  });

  let results = [
    { name: 'calendar-sync', ...calendarSync },
    { name: 'gmail-atom', ...gmailAtom },
  ];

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
        `✗ ${CANARY_OP_ITEM_ENV} is not set. Name the burner's 1Password item with --op-item or export ${CANARY_OP_ITEM_ENV}.`,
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
  try {
    decoder = loadCalendarDecoder();
    poller = loadAtomPoller();
  } catch (err) {
    logError(err.message);
    return 1;
  }

  try {
    const result = await runLiveChecks({
      ...options,
      connector: cloud?.connectToPage,
      signIn: cloud ? () => cloud.signIn({ log, logError }) : undefined,
      openPages: openPagesFor({ cloud, options, log, logError }),
      sessionEnded: cloud?.sessionEnded,
      decoder,
      poller,
      log,
      logError,
    });
    return result.exitCode;
  } catch (err) {
    logError(`\n✗ Live wire checks could not run: ${err.message}`);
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
