import { app, session, type Session } from 'electron';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { DEFAULT_CLEAN_USER_AGENT, CHROME_USER_AGENT } from './constants.js';
import { createLogger } from './logger.js';
import { chromeBrands, chromeFullVersionBrands, serialiseBrands } from './browser-identity.js';

/**
 * Sanitizes User-Agent by removing Electron and automation tokens
 */
export function sanitizeUserAgent(ua?: string): string {
  if (!ua || ua.includes('Electron')) {
    return DEFAULT_CLEAN_USER_AGENT;
  }
  return ua
    .replace(/Electron\/[0-9.]+\s*/gi, '')
    .replace(/magimail\/[0-9.]+\s*/gi, '')
    .trim();
}

/** Chromium hands us either casing, so clear both before writing one. */
function setHeader(headers: Record<string, string>, name: string, value: string): void {
  delete headers[name.toLowerCase()];
  headers[name] = value;
}

/**
 * Refuses the page's own `Notification` API.
 *
 * Chromium would deliver a Gmail or Calendar web notification as an OS notification under the
 * same bundle identity the app uses, next to the native banner for the same message. That gives
 * the user two banners for one message, so the web channel is
 * refused both when a page asks and when Chromium checks a grant already stored in the partition.
 */
function denyWebNotifications(ses: Session): void {
  ses.setPermissionRequestHandler((_webContents, permission, callback) => {
    callback(permission !== 'notifications');
  });
  ses.setPermissionCheckHandler((_webContents, permission) => permission !== 'notifications');
}

/**
 * Configures an isolated Google session partition with a single Chrome identity:
 * headers, Client Hints and the page's own `navigator` all name the Chromium
 * actually running. There is no auth-endpoint branching; see
 * `docs/shared/sessions-and-security.md#browser-identity-and-authentication`.
 */
export function configureGoogleSession(
  ses: Session,
  customUA: string = DEFAULT_CLEAN_USER_AGENT,
): Session {
  const cleanUA = sanitizeUserAgent(customUA);

  denyWebNotifications(ses);

  // Governs `navigator.userAgent` in the page as well as the default header.
  ses.setUserAgent(cleanUA);

  ses.webRequest.onBeforeSendHeaders({ urls: ['*://*/*'] }, (details, callback) => {
    const requestHeaders = { ...details.requestHeaders };

    delete requestHeaders['X-Electron-Version'];
    delete requestHeaders['x-electron-version'];

    setHeader(requestHeaders, 'User-Agent', CHROME_USER_AGENT);

    // Electron sends no Sec-CH-UA headers while still exposing
    // `navigator.userAgentData`; Chrome sends both. Supplied from the same lists
    // the preload installs in the page, and only on secure origins, as Chrome does.
    if (details.url.startsWith('https://')) {
      setHeader(requestHeaders, 'Sec-CH-UA', serialiseBrands(chromeBrands()));
      setHeader(requestHeaders, 'Sec-CH-UA-Mobile', '?0');
      setHeader(requestHeaders, 'Sec-CH-UA-Platform', '"macOS"');
      setHeader(
        requestHeaders,
        'Sec-CH-UA-Full-Version-List',
        serialiseBrands(chromeFullVersionBrands()),
      );
    }

    // Sec-CH-UA-Platform-Version is deliberately omitted: high-entropy, so Chrome
    // states it only on request, and we have no honest value here. Saying nothing
    // cannot contradict what the page reports.

    callback({ cancel: false, requestHeaders });
  });

  return ses;
}

const log = createLogger('Accounts');

/**
 * Deletes partition directories no configured account uses.
 *
 * An account id is a uuid, so a removed account's partition is orphaned: nothing ever signs
 * in to it again, and its cookies are a Google session left on disk for the life of the
 * install. `removeAccount` clears the one it just removed; this catches a crash between the
 * two, and runs before any account-named session is created so nothing holds the files
 * open. `partitionPrefix` is the app's own marker (e.g. `magimail_account_`), so only that
 * app's partitions are considered.
 */
export function pruneOrphanPartitions(
  partitionPrefix: string,
  partitions: readonly string[],
): void {
  const keep = new Set(partitions.map((p) => p.replace(/^persist:/, '')));
  const root = nodePath.join(app.getPath('userData'), 'Partitions');
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return; // No Partitions directory yet: a fresh install.
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(partitionPrefix)) continue;
    if (keep.has(entry.name)) continue;
    try {
      fs.rmSync(nodePath.join(root, entry.name), { recursive: true, force: true });
      log.info(`Pruned the partition of a removed account: ${entry.name}`);
    } catch (err) {
      log.warn(`Could not prune the partition ${entry.name}:`, err);
    }
  }
}

/**
 * Writes each account's session storage to disk before the process goes.
 *
 * Driven by the partition list: the partitions are `persist:<app>_<id>`, so any
 * fixed pair of names would flush partitions that do not exist and miss the
 * ones that do.
 */
export function flushAccountSessions(partitions: readonly string[]): void {
  for (const partition of partitions) {
    try {
      session.fromPartition(partition).flushStorageData();
    } catch {
      // Teardown: a partition that has already gone is not worth failing the quit.
    }
  }
}

export interface PartitionedAccount {
  id: string;
  partition: string;
}

/**
 * Clears one account's partition cookies and storage. Needs no view, so it works with no
 * window. An account id is never reused, so the partition is never signed in again; the
 * directory itself is swept on the next launch.
 */
export function clearAccountPartition(account: PartitionedAccount): void {
  const ses = session.fromPartition(account.partition);
  void ses.clearStorageData().catch((err: unknown) => {
    log.warn(`Could not clear the session for the removed account ${account.id}:`, err);
  });
  void ses.clearCache().catch(() => {});
}
