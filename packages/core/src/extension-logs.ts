import * as fs from 'node:fs';
import * as path from 'node:path';

import { createLogger } from './logger.js';

const log = createLogger('ExtensionLogs');

/**
 * Copies `.log` files written by sandboxed extensions from the shared App Group container
 * into the app's log directory, beside `main.log`.
 *
 * The container path comes from a resolver because resolving it needs the app's native
 * addon and bundle identity; everything else is the same in both apps.
 */
export function syncExtensionLogs(
  targetDir: string,
  resolveGroupContainer: () => string | null,
): string[] {
  const copied: string[] = [];
  try {
    const container = resolveGroupContainer();
    if (!container) return copied;

    const groupLogsDir = path.join(container, 'logs');
    if (!fs.existsSync(groupLogsDir)) return copied;

    for (const entry of fs.readdirSync(groupLogsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.log')) continue;
      const dest = path.join(targetDir, entry.name);
      fs.mkdirSync(targetDir, { recursive: true });
      fs.copyFileSync(path.join(groupLogsDir, entry.name), dest);
      copied.push(dest);
    }
  } catch (error) {
    log.warn('Could not sync extension logs from the App Group container:', error);
  }
  return copied;
}
