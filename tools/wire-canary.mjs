#!/usr/bin/env node
/**
 * wire-canary.mjs
 *
 * Verifies that the live calendar sync feed format matches the schema expected
 * by the production decoder in apps/magical/src/calendar-decoder.ts. Evaluates
 * feeds in memory against a running test session without persisting event records.
 *
 * The fetch and the checks are in `tools/canary/checks/calendar-sync.mjs`, which this driver points
 * at a Magical instance's CDP port. Anything else that needs the same checks can drive that module
 * itself.
 */

import {
  ArgumentError,
  DEFAULT_CDP_PORT,
  DEFAULT_RANGE_DAYS,
  createCdpTransport,
  loadCalendarDecoder,
  parseArgs,
  parsePort,
  parsePositiveInt,
  runWireCanary,
} from './canary/checks/calendar-sync.mjs';

function printHelp() {
  console.log(`Usage: node tools/wire-canary.mjs [options]

Options:
  --port <port>       CDP port for running Magical demo instance (default: 9223)
  --target <match>    Filter page target title by substring (e.g. a word from the title)
  --range <days>      Event range in days to fetch from live endpoint (default: 14)
  --help, -h          Show this help message`);
}

let options;
try {
  options = parseArgs(process.argv.slice(2), {
    port: { key: 'port', read: parsePort },
    target: { key: 'targetMatch' },
    range: { key: 'rangeDays', read: parsePositiveInt },
  });
} catch (err) {
  if (!(err instanceof ArgumentError)) throw err;
  console.error(err.message);
  printHelp();
  process.exit(1);
}

if (options.help) {
  printHelp();
  process.exit(0);
}

const port = options.port ?? process.env.CDP_PORT ?? DEFAULT_CDP_PORT;
const targetMatch = options.targetMatch ?? '';
const rangeDays = options.rangeDays ?? DEFAULT_RANGE_DAYS;

let decoder;
try {
  decoder = loadCalendarDecoder();
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

runWireCanary({
  transport: createCdpTransport({
    port,
    targetMatch,
    unreachableHelp: [
      '  Launch Magical in demo mode with debug port:',
      '    nohup /Applications/Magical.app/Contents/MacOS/Magical --demo --debug-port=9223 >/tmp/magical-demo.log 2>&1 &',
    ],
  }),
  decoder,
  rangeDays,
  authHelp: {
    signedOut: '  Log into your test account in the Magical demo window first.',
    envelope: '  Please log into your test account in the Magical demo window.',
  },
  log: (...args) => console.log(...args),
  logError: (...args) => console.error(...args),
})
  .then((result) => process.exit(result.exitCode))
  .catch((err) => {
    console.error('\n✗ Fatal error during canary execution:', err);
    process.exit(1);
  });
