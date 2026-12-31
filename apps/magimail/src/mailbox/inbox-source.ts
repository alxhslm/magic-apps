import type { WebContentsView } from 'electron';
import { viewIsAlive, type AccountId } from '@magic-apps/core';
import type { NotificationCategory } from '../atom-poller.js';
import { readCachedInboxData, type CachedInboxSnapshot } from '../gmail-cache-reader.js';
import { readSyncThreadList } from './sync-thread-list.js';

/**
 * Where an account's Inbox rows come from.
 *
 * The Gmail cache reader and Gmail's thread-list query both produce a `CachedInboxSnapshot`,
 * so nothing above this interface knows which source an account has: the mailbox source
 * reconciles the snapshot into the ledger without asking where it came from.
 */
export interface InboxSource {
  /** The current Inbox rows, or null when nothing can be read right now. */
  read(limit: number): Promise<CachedInboxSnapshot | null>;
  /**
   * How many times a change hint rereads while the rows stay unchanged.
   *
   * The local cache rereads because a write Gmail's own page has just made can land in its
   * database a moment later. The thread-list query is the server's own state, so one read
   * answers it.
   */
  readonly hintReads: number;
}

export interface InboxSourceOptions {
  accountId: AccountId;
  /** The account's live view, while it has one. */
  getView?: (accountId: AccountId) => WebContentsView | undefined;
  /** The account's partition, where its cookies and captured `/sync/` headers live. */
  partition: string;
  fetchImpl?: (partition: string, url: string, init: RequestInit) => Promise<Response>;
  /** Reports whether the account has a usable offline cache. */
  onCacheStatus?: (accountId: AccountId, hasCache: boolean) => void;
  /** Reports cache-derived category counts for the missing-category UI. */
  onCacheCategoryCounts?: (
    accountId: AccountId,
    counts: Map<NotificationCategory, number>,
    timestamp?: number,
  ) => void;
}

const CACHE_HINT_READS = 3;

/** Gmail's local cache database, read in the account's renderer. */
export function createCacheInboxSource(options: InboxSourceOptions): InboxSource {
  return {
    hintReads: CACHE_HINT_READS,
    async read(limit) {
      const view = options.getView?.(options.accountId);
      if (!viewIsAlive(view)) return null;
      const snapshot = await readCachedInboxData(view.webContents, limit);
      if (snapshot) reportCacheStatus(options, snapshot);
      return snapshot;
    },
  };
}

/** Gmail's own Inbox thread-list query, which needs no renderer. */
export function createSyncInboxSource(options: InboxSourceOptions): InboxSource {
  return {
    hintReads: 1,
    read: (limit) =>
      readSyncThreadList({ partition: options.partition, fetchImpl: options.fetchImpl }, limit),
  };
}

/**
 * The Inbox source an account has.
 *
 * The local cache is used while Gmail keeps one. When a cache read reports that Gmail has
 * created no cache database, the thread list takes over for good: the rows are the same,
 * and the account may be one whose Gmail never writes the database at all.
 */
export function createInboxSource(options: InboxSourceOptions): InboxSource {
  const cache = createCacheInboxSource(options);
  const threadList = createSyncInboxSource(options);
  let useThreadList = false;

  return {
    get hintReads() {
      return useThreadList ? threadList.hintReads : cache.hintReads;
    },
    async read(limit) {
      if (!useThreadList) {
        const snapshot = await cache.read(limit);
        if (snapshot && snapshot.stats?.reason !== 'no-db') return snapshot;
        // A view that is loading or gone answers nothing; leave the account alone.
        if (!snapshot) return null;
        useThreadList = true;
      }
      return threadList.read(limit);
    },
  };
}

function reportCacheStatus(options: InboxSourceOptions, snapshot: CachedInboxSnapshot): void {
  if (snapshot.stats?.reason === 'no-db') {
    options.onCacheStatus?.(options.accountId, false);
    return;
  }
  if (!snapshot.stats?.reason) {
    options.onCacheStatus?.(options.accountId, true);
    if (snapshot.categoryCounts.size > 0) {
      options.onCacheCategoryCounts?.(options.accountId, snapshot.categoryCounts, snapshot.asOf);
    }
  }
}
