import { syncExtensionLogs as syncExtensionLogsFromCore } from '@magic-apps/core';
import { appGroupContainerPath } from '../native/native-widgets.js';

/**
 * Copies log files written by Magimail's sandboxed extensions from the shared App Group
 * container into the main application log directory, beside `main.log`.
 *
 * The resolver is overridable for tests; production uses the native addon's container path.
 */
export function syncExtensionLogs(
  targetDir: string,
  resolveGroupContainer: () => string | null = appGroupContainerPath,
): string[] {
  return syncExtensionLogsFromCore(targetDir, resolveGroupContainer);
}
