#!/usr/bin/env node
/**
 * run.mjs
 *
 * The live canary's entry point on a headless Linux box. It connects to the Chromium started by
 * `tools/canary-box/compose.yaml` over CDP and runs two checks against that browser's signed-in
 * burner account: the calendar wire check in `tools/canary/calendar-sync.mjs` and the Gmail Atom
 * feed check in `tools/canary/gmail-atom.mjs`. The checks and the verdicts belong to those
 * modules; this driver supplies the endpoint, runs both, and turns what they returned into the
 * next step to take on the box.
 *
 * The feeds stay in memory and nothing is signed in here. A signed-out or expired session is
 * reported for a person to fix over the container's web VNC. "Start and stop", "First-time burner
 * sign-in" and "Re-authenticating" in `docs/developer-guidelines/canary-box.md` are the procedure.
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
} from '../canary/calendar-sync.mjs';
import { createAtomTransport, loadAtomPoller, runAtomCanary } from '../canary/gmail-atom.mjs';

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
  'gmail-atom': {
    pageHost: 'mail.google.com',
    source: 'apps/magimail/src/atom-poller.ts',
  },
};

export const USAGE = `Usage: node tools/canary-box/run.mjs [options]

Runs the calendar wire check and the Gmail Atom feed check against the canary container's
Chromium over CDP.

Options:
  --endpoint <url>            CDP endpoint the container publishes (default: ${DEFAULT_ENDPOINT})
  --allow-remote-endpoint     Permit an endpoint that is not on this machine
  --target <match>            Filter the page target by a substring of its title
  --range <days>              Event range in days to fetch (default: ${DEFAULT_RANGE_DAYS})
  --help, -h                  Show this help message`;

const FLAGS = {
  endpoint: { key: 'endpoint' },
  'allow-remote-endpoint': { key: 'allowRemoteEndpoint', takesValue: false },
  target: { key: 'targetMatch' },
  range: { key: 'rangeDays', read: parsePositiveInt },
};

/**
 * Reads the driver's command line, refusing anything it would have to guess at.
 *
 * A CDP endpoint hands over the signed-in browser, so the driver opens one only where it runs
 * unless the caller passes `--allow-remote-endpoint`.
 */
export function parseArgs(argv) {
  const options = readSharedArgs(argv, FLAGS);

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
 * The lines for one check that did not pass: what it found, and the step on the box that answers
 * it. Only the driver knows which page a check needed or which app source owns it.
 */
function checkLines({ name, reason, checks = [] }) {
  const wording = CHECK_WORDING[name] ?? { pageHost: name, source: name };
  const failed = checks.filter((check) => check.status === 'fail').length;

  switch (reason) {
    case 'auth-expired':
      return [
        `✗ ${name} did not run: the burner session is signed out or expired.`,
        `  Sign in again at https://${wording.pageHost}/ over the container's web VNC, then re-run.`,
      ];
    case 'cdp-unreachable':
      return [
        `✗ ${name} did not run: the CDP endpoint is not answering.`,
        '  Start the container: docker compose -f tools/canary-box/compose.yaml up -d',
      ];
    case 'no-calendar-target':
    case 'no-mail-target':
      return [
        `✗ ${name} did not run: no ${wording.pageHost} page is open in the container's browser.`,
        `  Open https://${wording.pageHost}/ in it over the web VNC and sign in, then re-run.`,
      ];
    case 'cdp-socket':
      return [
        `✗ ${name} did not run: the CDP page socket never opened or stopped answering.`,
        '  Check the container and its relay: docker compose -f tools/canary-box/compose.yaml ps',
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
 */
export function outcomeSummary({ exitCode, results = [] }) {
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
    ...results.filter((result) => result.exitCode !== 0).flatMap(checkLines),
  ];
  return {
    exitCode,
    stream: exitCode === 0 ? 'log' : 'error',
    lines: [...new Set(lines)],
  };
}

/** Prints the outcome and returns the exit code to leave with. */
export function reportOutcome(result, { log = () => {}, logError = () => {} } = {}) {
  const { exitCode, stream, lines } = outcomeSummary(result);
  const write = stream === 'log' ? log : logError;
  for (const line of lines) write(line);
  return exitCode;
}

/**
 * Runs both checks against a CDP endpoint and reports the combined outcome.
 *
 * Exported separately from `main` so tests can hand it a decoder, a poller and a stub endpoint
 * without built apps.
 */
export async function runLiveChecks({
  endpoint,
  targetMatch = '',
  rangeDays = DEFAULT_RANGE_DAYS,
  decoder,
  poller,
  log = () => {},
  logError = () => {},
}) {
  const calendarSync = await runWireCanary({
    transport: createCdpTransport({ endpoint, targetMatch }),
    decoder,
    rangeDays,
    log,
    logError,
  });
  const gmailAtom = await runAtomCanary({
    transport: createAtomTransport({ endpoint, targetMatch }),
    poller,
    log,
    logError,
  });

  const result = combineResults([
    { name: 'calendar-sync', ...calendarSync },
    { name: 'gmail-atom', ...gmailAtom },
  ]);
  reportOutcome(result, { log, logError });
  return result;
}

/** The CLI: parse, load the app modules, run the checks, exit with the combined code. */
export async function main(
  argv = process.argv.slice(2),
  { log = (...args) => console.log(...args), logError = (...args) => console.error(...args) } = {},
) {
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
    const result = await runLiveChecks({ ...options, decoder, poller, log, logError });
    return result.exitCode;
  } catch (err) {
    logError(`\n✗ Live wire checks could not run: ${err.message}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Sets the code rather than exiting, so output written to a pipe is flushed before the
  // process ends.
  main().then((code) => {
    process.exitCode = code;
  });
}
