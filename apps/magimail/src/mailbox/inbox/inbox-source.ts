import type { WebContentsView } from 'electron';
import type { AccountId } from '@magic-apps/core';
import type { NotificationCategory } from '../../atom-poller.js';
import { createCacheInboxSource, type CachedInboxSnapshot } from './gmail-cache-reader.js';
import { createSyncInboxSource } from './sync-thread-list.js';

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
  /** Reports whether the account's Inbox source can supply category counts. */
  onSourceStatus?: (accountId: AccountId, available: boolean) => void;
  /** Reports the Inbox source's category counts for the missing-category UI. */
  onCategoryCounts?: (
    accountId: AccountId,
    counts: Map<NotificationCategory, number>,
    timestamp?: number,
  ) => void;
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

  // Whichever source answered, the account has the category counts a source supplies.
  const report = (snapshot: CachedInboxSnapshot | null): CachedInboxSnapshot | null => {
    if (!snapshot) {
      options.onSourceStatus?.(options.accountId, false);
      return null;
    }
    options.onSourceStatus?.(options.accountId, true);
    if (snapshot.categoryCounts.size > 0) {
      options.onCategoryCounts?.(options.accountId, snapshot.categoryCounts, snapshot.asOf);
    }
    return snapshot;
  };

  return {
    get hintReads() {
      return useThreadList ? threadList.hintReads : cache.hintReads;
    },
    async read(limit) {
      if (!useThreadList) {
        const snapshot = await cache.read(limit);
        if (snapshot && snapshot.stats?.reason !== 'no-db') return report(snapshot);
        // A view that is loading or gone answers nothing; leave the account alone. The
        // switch therefore needs one cache read with a live view to report `no-db`.
        if (!snapshot) return null;
        useThreadList = true;
      }
      return report(await threadList.read(limit));
    },
  };
}
