/**
 * Whether this run must drive Calendar and Gmail through their DOM rather than the
 * captured `/sync/` traffic.
 *
 * The sync drivers decline when the partition has no capture, which on a signed-in
 * account lasts a couple of seconds after launch. That makes the DOM path — the
 * recurring-event scope modal, the click-and-confirm waits, the chip click — impossible
 * to reach on demand, so it was tested by editing the driver order and rebuilding. This
 * flag declines every direct write instead, and the fallback driver takes the page path
 * exactly as it would after a failed write.
 *
 * `--force-dom-actions` is the launch argument, so an installed build can be tested;
 * `MAGIC_APPS_FORCE_DOM_ACTIONS=1` is the environment spelling for a child process or a
 * script that cannot pass arguments.
 */
export function isDomActionsForced(
  argv: string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.MAGIC_APPS_FORCE_DOM_ACTIONS === '1') return true;
  return argv.includes('--force-dom-actions');
}
