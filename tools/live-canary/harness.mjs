#!/usr/bin/env node
/**
 * harness.mjs
 *
 * The live canary's entry point on a headless Linux box. It connects to the Chromium started by
 * `tools/live-canary/compose.yaml` over CDP and runs the calendar wire check against that
 * browser's signed-in burner account. The checks and the verdict belong to
 * `tools/wire-canary-core.mjs`; this driver supplies the endpoint and turns the core's reason into
 * the next step to take on the box.
 *
 * The feed stays in memory and nothing is signed in here. A signed-out or expired session is
 * reported for a person to fix over the container's web VNC. The procedure, including how to
 * start the container and sign in, is `docs/developer-guidelines/live-canary.md`.
 */
import { URL, pathToFileURL } from 'node:url';
import {
  DEFAULT_RANGE_DAYS,
  createCdpTransport,
  loadCalendarDecoder,
  runWireCanary,
} from '../wire-canary-core.mjs';

/** The loopback port `tools/live-canary/compose.yaml` publishes CDP on. */
export const DEFAULT_ENDPOINT = 'http://127.0.0.1:9222';

export const USAGE = `Usage: node tools/live-canary/harness.mjs [options]

Runs the calendar wire check against the canary container's Chromium over CDP.

Options:
  --endpoint <url>   CDP endpoint the container publishes (default: ${DEFAULT_ENDPOINT})
  --target <match>   Filter the page target by a substring of its title
  --range <days>     Event range in days to fetch (default: ${DEFAULT_RANGE_DAYS})
  --help, -h         Show this help message`;

class ArgumentError extends Error {}

function readValue(argv, index, flag) {
  const value = argv[index];
  if (value === undefined || value.startsWith('--')) {
    throw new ArgumentError(`${flag} needs a value`);
  }
  return value;
}

/** Reads the harness's command line, refusing anything it would have to guess at. */
export function parseArgs(argv) {
  const options = {
    endpoint: DEFAULT_ENDPOINT,
    targetMatch: '',
    rangeDays: DEFAULT_RANGE_DAYS,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--endpoint') {
      const value = readValue(argv, ++i, arg);
      let parsed;
      try {
        parsed = new URL(value);
      } catch {
        throw new ArgumentError(`--endpoint is not a URL: ${value}`);
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new ArgumentError(`--endpoint must be http or https: ${value}`);
      }
      options.endpoint = value;
    } else if (arg === '--target') {
      options.targetMatch = readValue(argv, ++i, arg);
    } else if (arg === '--range') {
      const raw = readValue(argv, ++i, arg);
      const days = Number.parseInt(raw, 10);
      if (!Number.isInteger(days) || String(days) !== raw || days <= 0) {
        throw new ArgumentError(`--range needs a positive number of days: ${raw}`);
      }
      options.rangeDays = days;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else {
      throw new ArgumentError(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

/**
 * Points a CDP websocket URL at the endpoint the harness actually reached.
 *
 * A browser builds `webSocketDebuggerUrl` out of the host it was asked on, and across a published
 * port or a container that host is the container's own, not the one the harness can open. The
 * endpoint's host replaces it and the path and query are kept, so the socket opens where the
 * target list came from.
 */
export function rewriteWebSocketUrl(debuggerUrl, endpoint) {
  let reported;
  let base;
  try {
    reported = new URL(debuggerUrl);
    base = new URL(endpoint);
  } catch {
    return debuggerUrl;
  }
  const protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${base.host}${reported.pathname}${reported.search}`;
}

/**
 * What the harness leaves a reader with once the core has returned.
 *
 * `exitCode` is the core's, unchanged: 0 passed, 1 the wire check failed, 2 the run never reached
 * a signed-in session. The lines say which box step comes next, because the core cannot know
 * where its account is signed in.
 */
export function outcomeSummary({ exitCode, reason, checks = [] }) {
  const failed = checks.filter((check) => check.status === 'fail').length;

  switch (reason) {
    case 'passed':
      return {
        exitCode,
        stream: 'log',
        lines: [`✓ Live wire check passed (${checks.length} checks, exit ${exitCode}).`],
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
          '  Start the container: docker compose -f tools/live-canary/compose.yaml up -d',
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
  const transport = createCdpTransport({
    endpoint,
    targetMatch,
    rewriteWebSocketUrl: (url) => rewriteWebSocketUrl(url, endpoint),
  });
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
