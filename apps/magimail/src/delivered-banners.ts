import * as fs from 'node:fs';
import * as path from 'node:path';
import * as electron from 'electron';
import { readSecretFile, writeSecretFile } from '@magic-apps/core';
import { createLogger } from '@magic-apps/core/logger';
import { withdrawNotifications } from '@magic-apps/core/notifications';
import { toGmailUrlId } from './atom-poller.js';
import type { TrayMessageItem } from './tray-payload.js';

const log = createLogger('DeliveredBanners');

/**
 * How many delivered banners one account keeps.
 *
 * The feed's unread window is twenty threads, so this is far above any live set
 * and only stops a machine that never reads its mail from growing the file
 * without bound.
 */
export const MAX_DELIVERED_BANNERS = 500;

/**
 * One banner the app posted and has not yet taken back.
 *
 * `messageId` is the Atom feed's entry id, which is also the notification id's
 * suffix; `threadId` is the id banner actions and deep links address. Gmail
 * rewrites an opened thread's URL from the legacy id to its canonical form, so
 * matching has to accept whichever spelling the caller saw.
 */
export interface DeliveredBanner {
  messageId: string;
  threadId: string;
}

interface DeliveredBannerState {
  banners: DeliveredBanner[];
}

/** The notification id a banner for this Atom entry is posted under. */
export function bannerNotificationId(messageId: string): string {
  return `magimail.${messageId}`;
}

function getApp(): typeof electron.app | undefined {
  try {
    if ('app' in electron) {
      return (electron as unknown as { app?: typeof electron.app }).app;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function stateDir(): string {
  const electronApp = getApp();
  const userData =
    typeof electronApp?.getPath === 'function'
      ? electronApp.getPath('userData')
      : '/tmp/magimail-delivered-banners';
  const dir = path.join(userData, 'delivered-banners');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function statePath(accountId: string): string {
  return path.join(stateDir(), `${accountId}.json`);
}

function parseBanner(raw: unknown): DeliveredBanner | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as { messageId?: unknown; threadId?: unknown };
  if (typeof candidate.messageId !== 'string' || typeof candidate.threadId !== 'string') {
    return null;
  }
  const messageId = candidate.messageId.trim();
  const threadId = candidate.threadId.trim();
  return messageId && threadId ? { messageId, threadId } : null;
}

function loadBanners(accountId: string): DeliveredBanner[] {
  try {
    const state = readSecretFile<DeliveredBannerState>(statePath(accountId));
    if (!state || !Array.isArray(state.banners)) return [];
    return state.banners
      .map(parseBanner)
      .filter((banner): banner is DeliveredBanner => banner !== null)
      .slice(-MAX_DELIVERED_BANNERS);
  } catch (err) {
    // The file only earns its keep if it opens; a replacement rebuilds it from
    // the banners this launch posts, and a banner it cannot name stays put.
    log.warn(`Discarding delivered banner state for ${accountId}:`, err);
    return [];
  }
}

function saveBanners(accountId: string, banners: DeliveredBanner[]): void {
  try {
    writeSecretFile(statePath(accountId), { banners: banners.slice(-MAX_DELIVERED_BANNERS) });
  } catch (err) {
    log.warn(`Could not store delivered banner state for ${accountId}:`, err);
  }
}

/**
 * Every spelling of one identifier that could name the same message or thread.
 *
 * Gmail's Atom feed reports decimal ids while its URLs take the hex form, and
 * permalink references carry either behind a `thread-f:`/`msg-f:` prefix. Adding
 * the aliases to both sides means a caller never has to know which form the
 * stored id was recorded in.
 */
function expandIdentifiers(identifiers: Iterable<string>): Set<string> {
  const expanded = new Set<string>();
  const add = (value: string | null | undefined): void => {
    if (!value) return;
    const trimmed = value.trim();
    if (!trimmed) return;
    expanded.add(trimmed);
    if (/^[0-9a-f]+$/i.test(trimmed)) expanded.add(trimmed.toLowerCase());
    const urlId = toGmailUrlId(trimmed);
    if (urlId) {
      expanded.add(urlId);
      if (/^[0-9a-f]+$/i.test(urlId)) expanded.add(urlId.toLowerCase());
    }
  };

  for (const raw of identifiers) {
    add(raw);
    if (!raw) continue;
    const reference = raw.trim().match(/^(?:thread|msg)-[fa]:(.+)$/i);
    if (reference) {
      const refId = reference[1].replace(/^r-/i, '');
      add(refId);
      add(toGmailUrlId(refId));
    }
  }
  return expanded;
}

function bannerIdentifiers(banner: DeliveredBanner): Set<string> {
  return expandIdentifiers([banner.messageId, banner.threadId]);
}

function matchesAny(banner: DeliveredBanner, wanted: ReadonlySet<string>): boolean {
  for (const id of bannerIdentifiers(banner)) {
    if (wanted.has(id)) return true;
  }
  return false;
}

function withdrawMatched(
  accountId: string,
  banners: DeliveredBanner[],
  wanted: ReadonlySet<string>,
  reason: string,
): { withdrawn: string[]; kept: DeliveredBanner[] } {
  const kept: DeliveredBanner[] = [];
  const matched: DeliveredBanner[] = [];
  for (const banner of banners) {
    if (matchesAny(banner, wanted)) matched.push(banner);
    else kept.push(banner);
  }
  if (matched.length === 0) return { withdrawn: [], kept };

  const notificationIds = matched.map((banner) => bannerNotificationId(banner.messageId));
  withdrawNotifications(notificationIds);
  saveBanners(accountId, kept);
  log.info(`Withdrew ${notificationIds.length} banner(s) for ${accountId}: ${reason}`);
  return { withdrawn: notificationIds, kept };
}

/** Records banners that were actually posted, so they can be taken back later. */
export function trackDeliveredBanners(
  accountId: string,
  messages: readonly { id: string; threadId?: string }[],
): void {
  const additions: DeliveredBanner[] = [];
  for (const message of messages) {
    const messageId = message.id.trim();
    if (!messageId) continue;
    const threadId = (message.threadId || toGmailUrlId(messageId) || messageId).trim();
    additions.push({ messageId, threadId });
  }
  if (additions.length === 0) return;

  const banners = loadBanners(accountId);
  for (const addition of additions) {
    const existing = banners.find((banner) => banner.messageId === addition.messageId);
    if (existing) existing.threadId = addition.threadId;
    else banners.push(addition);
  }
  saveBanners(accountId, banners);
}

/**
 * Takes back every delivered banner for the named message or thread.
 *
 * Callers pass every id they have for the affected thread — message id, legacy
 * thread id, canonical id — because a banner is recorded under the feed's ids
 * while Gmail's page may know the thread by another spelling. Returns the
 * notification ids that were withdrawn.
 */
export function withdrawDeliveredBannersForThread(
  accountId: string,
  identifiers: readonly string[],
  reason = 'thread current',
): string[] {
  const wanted = expandIdentifiers(identifiers);
  if (wanted.size === 0) return [];
  const banners = loadBanners(accountId);
  if (banners.length === 0) return [];
  return withdrawMatched(accountId, banners, wanted, reason).withdrawn;
}

/**
 * Retires banners a complete feed no longer lists.
 *
 * The feed carries unread mail only, so absence from a complete feed means the
 * thread was read, archived or deleted — including while the app was closed. A
 * truncated feed cannot prove absence, because the thread may sit beyond its
 * window, so nothing is withdrawn from one by absence.
 */
export function reconcileDeliveredBannersWithFeed(
  accountId: string,
  entries: readonly { id?: string; threadId?: string }[],
  complete: boolean,
): string[] {
  if (!complete) return [];
  const feedIds = expandIdentifiers(
    entries.flatMap((entry) => [entry.id ?? '', entry.threadId ?? '']),
  );
  const banners = loadBanners(accountId);
  if (banners.length === 0) return [];

  const stale = banners.filter((banner) => !matchesAny(banner, feedIds));
  if (stale.length === 0) return [];
  const staleKeys = new Set(stale.map((banner) => banner.messageId));
  const notificationIds = stale.map((banner) => bannerNotificationId(banner.messageId));
  withdrawNotifications(notificationIds);
  saveBanners(
    accountId,
    banners.filter((banner) => !staleKeys.has(banner.messageId)),
  );
  log.info(`Withdrew ${notificationIds.length} stale banner(s) for ${accountId}: feed`);
  return notificationIds;
}

/**
 * Retires banners a cache read shows as read.
 *
 * A missing row proves nothing — the cache returns the newest slice of the
 * inbox and hides archived mail — so only an explicit `unread: false` counts.
 */
export function reconcileDeliveredBannersWithCache(
  accountId: string,
  messages: readonly Pick<TrayMessageItem, 'id' | 'threadId' | 'unread'>[],
): string[] {
  const readIdentifiers: string[] = [];
  for (const message of messages) {
    if (message.unread !== false) continue;
    if (message.id) readIdentifiers.push(message.id);
    if (message.threadId) readIdentifiers.push(message.threadId);
  }
  if (readIdentifiers.length === 0) return [];
  return withdrawDeliveredBannersForThread(accountId, readIdentifiers, 'cache read');
}

/** Takes back every banner belonging to one account and forgets its record. */
export function forgetDeliveredBanners(accountId: string): void {
  const banners = loadBanners(accountId);
  if (banners.length > 0) {
    const notificationIds = banners.map((banner) => bannerNotificationId(banner.messageId));
    withdrawNotifications(notificationIds);
    log.info(`Withdrew ${notificationIds.length} banner(s) for removed account ${accountId}`);
  }
  try {
    fs.rmSync(statePath(accountId), { force: true });
  } catch (err) {
    log.warn(`Could not remove delivered banner state for ${accountId}:`, err);
  }
}

/**
 * Deletes delivered-banner files for accounts that are no longer configured.
 *
 * Same reasoning as the poller's orphan sweep: an interrupted removal leaves a
 * file nothing will read again, and its account id is one nobody has.
 */
export function sweepOrphanedDeliveredBanners(activeAccountIds: readonly string[]): void {
  const keep = new Set(activeAccountIds);
  let dir: string;
  try {
    dir = stateDir();
  } catch {
    return;
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return; // No delivered-banners directory yet: a fresh install.
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const accountId = entry.name.slice(0, -'.json'.length);
    if (keep.has(accountId)) continue;
    try {
      const banners = loadBanners(accountId);
      if (banners.length > 0) {
        withdrawNotifications(banners.map((banner) => bannerNotificationId(banner.messageId)));
      }
      fs.rmSync(path.join(dir, entry.name), { force: true });
      log.info(`Pruned orphaned delivered banners for removed account: ${accountId}`);
    } catch (err) {
      log.warn(`Could not prune delivered banners ${entry.name}:`, err);
    }
  }
}
