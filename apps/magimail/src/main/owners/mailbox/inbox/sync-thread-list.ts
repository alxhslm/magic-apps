import { session } from 'electron';
import { createLogger } from '@magic-apps/core/logger';
import type { NotificationCategory } from '../atom-poller.js';
import { gmailSyncStateFor } from '../gmail-sync-state.js';
import type { CachedInboxSnapshot } from './gmail-cache-reader.js';
import { syncEndpoint } from '../../../thread-actions/sync-driver.js';
import type { TrayMessageItem } from '../../../../lib/tray-payload.js';
import type { InboxSource, InboxSourceOptions } from './inbox-source.js';

const log = createLogger('SyncThreadList');

const CATEGORY_LABELS: Record<string, NotificationCategory> = {
  '^smartlabel_personal': 'primary',
  '^smartlabel_notification': 'updates',
  '^smartlabel_unim_notification': 'updates',
  '^smartlabel_promo': 'promotions',
  '^smartlabel_social': 'social',
  '^smartlabel_group': 'forums',
};

/** How many rows the list query asks for when the caller does not say. */
export const THREAD_LIST_LIMIT = 50;

/**
 * The most rows a thread-list read asks for.
 *
 * The limit counts messages, and each one costs about 2 KB of metadata, so a read as large
 * as the local cache's 400 rows would be near a megabyte of network payload. A hundred
 * covers the popover's twenty rows with room to spare while staying near one calendar
 * range fetch.
 */
export const MAX_THREAD_LIST_LIMIT = 100;

/**
 * Builds Gmail's Inbox thread-list query.
 *
 * The answer carries each Inbox thread with its messages' references, labels, subject,
 * sender, snippet and time; the same fields the local cache holds, from the protocol the
 * triage write already posts to. An account whose Gmail creates no cache database reads
 * the inbox through it instead.
 */
export function buildThreadListPayload(
  now: number = Date.now(),
  limit: number = THREAD_LIST_LIMIT,
): unknown[] {
  return [
    [1, null, null, 0],
    null,
    [1, null, null, null, [null, limit], null, 1],
    [null, 1, now, 0],
    2,
  ];
}

/** The row kinds a thread's messages arrive as. */
type ThreadMessageEntry = unknown[];

/**
 * Where each field sits in a message entry of the list answer.
 *
 * Gmail's `/sync/` payloads are positional protobuf JSON, so the indices are the contract:
 * field 0 is the message's reference (`msg-f:` or `msg-a:`), 1 is the sender as
 * `[1, email, name]`, 6 is the time in epoch milliseconds, 7 the subject, 9 the snippet, 10
 * the labels (where Inbox is `^i`, Trash `^k`, unread `^u` and the category is a
 * `^smartlabel_*` id) and 55 the message's 16-hex Atom id. A thread node starts with its
 * `thread-f:` reference. `msg-a:bump-…` entries are not messages and carry no Atom id.
 */

/**
 * Collects the thread nodes and their message entries from a list answer.
 *
 * A thread node starts with its `thread-f:` reference; a message entry is the array whose
 * first element is the message's reference and whose field 55 is its 16-hex Atom id.
 */
function collectMessagesByThread(node: unknown, out: Map<string, ThreadMessageEntry[]>): void {
  if (!Array.isArray(node)) return;
  if (typeof node[0] === 'string' && /^thread-[a-z]:/.test(node[0])) {
    const messages: ThreadMessageEntry[] = [];
    collectMessageEntries(node, messages);
    if (messages.length > 0 && !out.has(node[0])) out.set(node[0], messages);
  }
  for (const child of node) collectMessagesByThread(child, out);
}

function collectMessageEntries(node: unknown, out: ThreadMessageEntry[]): void {
  if (!Array.isArray(node)) return;
  if (
    typeof node[0] === 'string' &&
    /^msg-[a-z]:/.test(node[0]) &&
    !node[0].startsWith('msg-a:bump-') &&
    typeof node[55] === 'string'
  ) {
    out.push(node);
  }
  for (const child of node) collectMessageEntries(child, out);
}

function stringAt(entry: unknown[], index: number): string {
  const value = entry[index];
  return typeof value === 'string' ? value : '';
}

function numberAt(entry: unknown[], index: number): number {
  const value = entry[index];
  return typeof value === 'number' ? value : 0;
}

function senderAt(entry: unknown[]): string {
  const sender = entry[1];
  if (!Array.isArray(sender)) return '';
  const email = typeof sender[1] === 'string' ? sender[1] : '';
  const name = typeof sender[2] === 'string' ? sender[2] : '';
  return name && email ? `${name} <${email}>` : email || name;
}

function labelsAt(entry: unknown[]): string[] {
  const labels = entry[10];
  return Array.isArray(labels)
    ? labels.filter((label): label is string => typeof label === 'string')
    : [];
}

function resolveCategory(labels: readonly string[]): NotificationCategory {
  for (const label of labels) {
    const category = CATEGORY_LABELS[label];
    if (category && category !== 'primary') return category;
  }
  return 'primary';
}

/**
 * Turns a thread-list answer into the same snapshot the Gmail cache reader returns.
 *
 * A thread is described by its newest message, its hex Atom id, sender, snippet and time:
 * the same row the cache reader builds, so the ledger joins either to the feed's entry on
 * the same id. Read state, category and Inbox membership come from every message's labels
 * together, because a thread shows unread while any message in it is unread. Each row also
 * carries Gmail's own `thread-f:` and message references, which the triage write names.
 *
 * Returns null when the answer is not the list JSON or carries no Inbox thread.
 */
export function parseThreadListSnapshot(
  responseBody: string,
  now: number = Date.now(),
): CachedInboxSnapshot | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(responseBody);
  } catch {
    return null;
  }

  const byThread = new Map<string, ThreadMessageEntry[]>();
  collectMessagesByThread(parsed, byThread);
  if (byThread.size === 0) return null;

  const messages: TrayMessageItem[] = [];
  const categoryCounts = new Map<NotificationCategory, number>();
  let inboxUnreadTotal = 0;
  let scanned = 0;
  let inbox = 0;

  for (const [threadRef, entries] of byThread) {
    scanned += 1;
    const labels: string[] = [];
    for (const entry of entries) labels.push(...labelsAt(entry));
    if (!labels.includes('^i') || labels.includes('^k')) continue;
    inbox += 1;

    const newest = entries.reduce((best, entry) =>
      numberAt(entry, 6) >= numberAt(best, 6) ? entry : best,
    );
    const atomId = stringAt(newest, 55);
    if (!atomId) continue;

    const unread = labels.includes('^u');
    const category = resolveCategory(labels);
    if (unread) {
      inboxUnreadTotal += 1;
      categoryCounts.set(category, (categoryCounts.get(category) ?? 0) + 1);
    }

    messages.push({
      id: atomId,
      threadId: atomId,
      threadRef,
      messageRefs: entries.map((entry) => stringAt(entry, 0)).filter(Boolean),
      from: senderAt(newest),
      subject: stringAt(newest, 7),
      snippet: stringAt(newest, 9),
      modified: numberAt(newest, 6) ? new Date(numberAt(newest, 6)) : undefined,
      category,
      unread,
    });
  }

  if (messages.length === 0) return null;
  messages.sort((a, b) => timestampOf(b) - timestampOf(a));
  return {
    messages,
    categoryCounts,
    inboxUnreadTotal,
    asOf: now,
    stats: { scanned, inbox },
  };
}

function timestampOf(message: TrayMessageItem): number {
  return message.modified instanceof Date ? message.modified.getTime() : 0;
}

export interface SyncThreadListOptions {
  /** The account's partition, where its cookies and captured `/sync/` headers live. */
  partition: string;
  /** Test seam: a main-process fetch without a live partition. */
  fetchImpl?: (partition: string, url: string, init: RequestInit) => Promise<Response>;
  now?: number;
}

/**
 * Reads the Inbox through Gmail's own thread-list query.
 *
 * Needs no renderer: the partition's cookies authenticate the request and the headers
 * Gmail's `/sync/` traffic carried are replayed from `gmail-sync-state.ts`. Returns null
 * when no headers have been captured, the request is refused, or the answer is not the list.
 */
export async function readSyncThreadList(
  options: SyncThreadListOptions,
  limit: number = THREAD_LIST_LIMIT,
): Promise<CachedInboxSnapshot | null> {
  const captured = gmailSyncStateFor(options.partition);
  if (!captured) {
    log.info(`No captured /sync/ headers for ${options.partition}; the thread list cannot be read`);
    return null;
  }

  const headers = {
    ...captured.headers,
    'Content-Type': 'application/json',
    'X-Google-BTD': '1',
  };
  const url = syncEndpoint(captured.accountIndex);
  const payload = buildThreadListPayload(options.now ?? Date.now(), limit);

  try {
    const fetchImpl =
      options.fetchImpl ??
      ((partition: string, target: string, init: RequestInit) =>
        session.fromPartition(partition).fetch(target, init));
    const response = await fetchImpl(options.partition, url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      cache: 'no-store',
    });
    const text = await response.text();
    if (!response.ok) {
      log.warn(`Thread list refused: HTTP ${response.status}`);
      return null;
    }
    if (text.startsWith('["er"')) {
      log.warn('Thread list answered an "er" envelope despite HTTP 200');
      return null;
    }
    const snapshot = parseThreadListSnapshot(text, options.now ?? Date.now());
    if (!snapshot) {
      log.info('Thread list answered without a readable Inbox');
    }
    return snapshot;
  } catch (err) {
    log.warn(`Thread list read failed: ${err}`);
    return null;
  }
}

/** Gmail's own Inbox thread-list query, which needs no renderer. */
export function createSyncInboxSource(options: InboxSourceOptions): InboxSource {
  return {
    hintReads: 1,
    read: (limit) =>
      readSyncThreadList(
        { partition: options.partition, fetchImpl: options.fetchImpl },
        Math.min(limit, MAX_THREAD_LIST_LIMIT),
      ),
  };
}
