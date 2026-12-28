#!/usr/bin/env node
/**
 * run.mjs
 *
 * The live canary's entry point on a headless Linux box. It connects to the Chromium started by
 * `tools/canary-box/compose.yaml` over CDP and runs the calendar wire check against that
 * browser's signed-in burner account. The checks and the verdict belong to
 * `tools/canary/calendar-sync.mjs`; this driver supplies the endpoint and turns the check.s reason into
 * the next step to take on the box.
 *
 * The feed stays in memory and nothing is signed in here. A signed-out or expired session is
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

/** The loopback port `tools/canary-box/compose.yaml` publishes CDP on. */
export const DEFAULT_ENDPOINT = 'http://127.0.0.1:9222';

/** Hosts that answer on the machine the driver runs on. */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export const USAGE = `Usage: node tools/canary-box/run.mjs [options]

Runs the calendar wire check against the canary container's Chromium over CDP.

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
 * What the driver leaves a reader with once the core has returned.
 *
 * `exitCode` is the core's, unchanged: 0 passed, 1 the wire check failed, 2 the run never reached
 * a signed-in session. The lines say which box step comes next, because the core cannot know
 * where its account is signed in. A pass names how many checks were skipped, since a burner
 * calendar with nothing seeded in it passes on the envelope alone.
 */
export function outcomeSummary({ exitCode, reason, checks = [] }) {
  const failed = checks.filter((check) => check.status === 'fail').length;
  const skipped = checks.filter((check) => check.status === 'skip').length;

  switch (reason) {
    case 'passed':
      return {
        exitCode,
        stream: 'log',
        lines: [
          `✓ Live wire check passed (${checks.length} checks, ${skipped} skipped, exit ${exitCode}).`,
        ],
      };
    case 'auth-expired':
      return {
        exitCode,
        stream: 'error',
        lines: [
          `✗ Live wire check did not run (exit ${exitCode}): the burner session is signed out or expired.`,
          "  Sign in again at https://calendar.google.com over the container's web VNC, then re-run.",
        ],
      };
    case 'cdp-unreachable':
      return {
        exitCode,
        stream: 'error',
        lines: [
          `✗ Live wire check did not run (exit ${exitCode}): the CDP endpoint is not answering.`,
          '  Start the container: docker compose -f tools/canary-box/compose.yaml up -d',
        ],
      };
    case 'no-calendar-target':
      return {
        exitCode,
        stream: 'error',
        lines: [
          `✗ Live wire check did not run (exit ${exitCode}): no calendar.google.com page is open in the container's browser.`,
          '  Open https://calendar.google.com in it over the web VNC and sign in, then re-run.',
        ],
      };
    case 'cdp-socket':
      return {
        exitCode,
        stream: 'error',
        lines: [
          `✗ Live wire check did not run (exit ${exitCode}): the CDP page socket never opened or stopped answering.`,
          '  Check the container and its relay: docker compose -f tools/canary-box/compose.yaml ps',
        ],
      };
    case 'failed':
      return {
        exitCode,
        stream: 'error',
        lines: [
          `✗ Live wire check failed (exit ${exitCode}): ${failed} structural check(s) failed.`,
          '  The failing check names what moved; compare it with apps/magical/src/calendar-decoder.ts.',
        ],
      };
    case 'http-error':
    case 'json-parse':
      return {
        exitCode,
        stream: 'error',
        lines: [
          `✗ Live wire check failed (exit ${exitCode}): the feed answer could not be read (${reason}).`,
        ],
      };
    default:
      return {
        exitCode,
        stream: 'error',
        lines: [`✗ Live wire check ended with reason "${reason}" (exit ${exitCode}).`],
      };
  }
}

/** Prints the outcome and returns the exit code to leave with. */
export function reportOutcome(result, { log = () => {}, logError = () => {} } = {}) {
  const { exitCode, stream, lines } = outcomeSummary(result);
  const write = stream === 'log' ? log : logError;
  for (const line of lines) write(line);
  return exitCode;
}

/**
 * Runs the wire check against a CDP endpoint and reports the outcome.
 *
 * Exported separately from `main` so tests can hand it a decoder and a stub endpoint without a
 * built Magical.
 */
export async function runLiveWireCheck({
  endpoint,
  targetMatch = '',
  rangeDays = DEFAULT_RANGE_DAYS,
  decoder,
  log = () => {},
  logError = () => {},
}) {
  const transport = createCdpTransport({ endpoint, targetMatch });
  const result = await runWireCanary({ transport, decoder, rangeDays, log, logError });
  reportOutcome(result, { log, logError });
  return result;
}

/** The CLI: parse, load the decoder, run the check, exit with the core's code. */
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
  try {
    decoder = loadCalendarDecoder();
  } catch (err) {
    logError(err.message);
    return 1;
  }

  try {
    const result = await runLiveWireCheck({ ...options, decoder, log, logError });
    return result.exitCode;
  } catch (err) {
    logError(`\n✗ Live wire check could not run: ${err.message}`);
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
