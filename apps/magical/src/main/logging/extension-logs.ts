import { syncExtensionLogs as syncExtensionLogsFromCore } from '@magic-apps/core';
import { appGroupContainerPath } from '../native/native-widgets.js';

/**
 * Copies logs that Magical's sandboxed extensions write into the shared App Group
 * container across to `~/Library/Logs/Magical/`, beside `main.log`.
 *
 * The resolver is overridable for tests; production uses the native addon's container path.
 */
export function syncExtensionLogs(
  targetDir: string,
  resolveGroupContainer: () => string | null = appGroupContainerPath,
): string[] {
  return syncExtensionLogsFromCore(targetDir, resolveGroupContainer);
}
