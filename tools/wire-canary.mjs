#!/usr/bin/env node
/**
 * wire-canary.mjs
 *
 * Verifies that the live calendar sync feed format matches the schema expected
 * by the production decoder in apps/magical/src/calendar-decoder.ts. Evaluates
 * feeds in memory against a running test session without persisting event records.
 *
 * The fetch-and-decode core is `wire-canary-core.mjs`, which this driver points at a Magical
 * instance's CDP port. Anything else that needs the same checks can drive that module itself.
 */

import {
  DEFAULT_CDP_PORT,
  DEFAULT_RANGE_DAYS,
  createCdpTransport,
  loadCalendarDecoder,
  runWireCanary,
} from './wire-canary-core.mjs';

// ---------------------------------------------------------------------------
// 1. Argument parsing
// ---------------------------------------------------------------------------

const argv = process.argv.slice(2);
let port = process.env.CDP_PORT || DEFAULT_CDP_PORT;
let targetMatch = '';
let rangeDays = DEFAULT_RANGE_DAYS;

for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  if (arg === '--port') {
    port = argv[++i];
  } else if (arg === '--target') {
    targetMatch = argv[++i];
  } else if (arg === '--range') {
    rangeDays = Number.parseInt(argv[++i], 10) || DEFAULT_RANGE_DAYS;
  } else if (arg === '--help' || arg === '-h') {
    printHelp();
    process.exit(0);
  } else {
    console.error(`Unknown argument: ${arg}`);
    printHelp();
    process.exit(1);
  }
}

function printHelp() {
  console.log(`Usage: node tools/wire-canary.mjs [options]

Options:
  --port <port>       CDP port for running Magical demo instance (default: 9223)
  --target <match>    Filter page target title by substring (e.g. test account email)
  --range <days>      Event range in days to fetch from live endpoint (default: 14)
  --help, -h          Show this help message`);
}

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
  authHelp: '  Log into your test account in the Magical demo window first.',
  log: (...args) => console.log(...args),
  logError: (...args) => console.error(...args),
})
  .then((result) => process.exit(result.exitCode))
  .catch((err) => {
    console.error('\n✗ Fatal error during canary execution:', err);
    process.exit(1);
  });
