import type { AccountId } from '@magic-apps/core';
import type { WebContents, WebContentsView } from 'electron';
import { session } from 'electron';
import { createLogger } from '@magic-apps/core/logger';
import { isDomActionsForced } from '@magic-apps/core/debug-flags';
import { DOM_ACTION_MAP } from '../dom-labels.js';
import { gmailSyncStateFor, headerNames } from '../gmail-sync-state.js';
import { isThreadReference } from '../thread-url.js';
import type { ThreadActionDriver, TriageAction } from './types.js';

const log = createLogger('SyncActionDriver');

/** Gmail's internal sync mutation endpoint, at the account slot Gmail itself used. */
export function syncEndpoint(accountIndex: string): string {
  return `https://mail.google.com/sync/u/${accountIndex}/i/s?hl=en-GB&c=1&rt=r&pt=ji`;
}

/** The toolbar refresh control, shared with the DOM driver's action map. */
const REFRESH_CONTROL_SELECTOR = DOM_ACTION_MAP.actions.refresh?.selectors?.[0] ?? 'div[act="20"]';

/**
 * One triage action's mutation, as the `/sync/` wire protocol names it.
 *
 * The label slots are `[add, remove, refs]`. The side a spec goes on is what the spec
 * does, not its command code, so archive's removal of `^i` sits in the remove slot.
 */
const SYNC_MUTATIONS: Record<
  TriageAction,
  { command: number; add: string[] | null; remove: string[] | null }
> = {
  archive: { command: 1414, add: null, remove: ['^i'] },
  trash: { command: 1413, add: ['^k'], remove: null },
  markUnread: { command: 1413, add: ['^u'], remove: null },
  markRead: { command: 1414, add: null, remove: ['^u', '^us'] },
};

/**
 * Converts a thread identifier (legacy hex from the Atom feed, decimal string,
 * or full thread reference) into the internal `thread-f:...` and `msg-f:...` references
 * expected by Gmail's `/sync/` wire protocol.
 */
export function toThreadReference(threadId: string): { threadRef: string; msgRef: string } | null {
  const clean = (threadId || '').trim();
  if (!clean) return null;

  // 1. 16-character hexadecimal ID from the Atom feed (e.g. "1a00000000000002")
  if (/^[0-9a-f]{16}$/i.test(clean)) {
    try {
      const dec = BigInt('0x' + clean).toString();
      return { threadRef: `thread-f:${dec}`, msgRef: `msg-f:${dec}` };
    } catch {
      return null;
    }
  }

  // 2. Direct decimal thread ID string
  if (/^\d{15,20}$/.test(clean)) {
    return { threadRef: `thread-f:${clean}`, msgRef: `msg-f:${clean}` };
  }

  // 3. Already a formatted thread reference (e.g. "thread-f:1873497444986126338")
  if (isThreadReference(clean)) {
    const typeChar = clean.charAt(7);
    const numPart = clean.slice(clean.indexOf(':') + 1);
    return { threadRef: clean, msgRef: `msg-${typeChar}:${numPart}` };
  }

  return null;
}

/**
 * Builds the `/sync/` mutation body for one action on one message.
 *
 * Built apart from the post so the wire shape is tested without a partition.
 */
export function buildSyncPayload(
  action: TriageAction,
  threadRef: string,
  msgRefs: readonly string[],
): unknown[] | null {
  const mutation = SYNC_MUTATIONS[action];
  if (!mutation) return null;

  const labelSpecs = [mutation.add, mutation.remove, msgRefs];
  return [
    null,
    [[[mutation.command, [threadRef, [null, null, null, null, null, null, labelSpecs]]]]],
    [3, 7808095, null, null, [30, 0], null, 1],
    [Date.now(), 1, Date.now() + 100, 0, 635],
    2,
  ];
}

/**
 * How many rows the thread-list query asks for.
 *
 * Gmail answers with whole threads, each carrying the references of its messages, so a row
 * the feed names by its newest message can be resolved to every message in its thread.
 */
const THREAD_LIST_LIMIT = 50;

/**
 * Builds the `/sync/` list query for the Inbox threads and their message references.
 *
 * The Atom feed names a thread by its newest message, and the sync mutation has to name the
 * message that carries the label. The feed alone therefore cannot mark a thread read when an
 * older message is the unread one; this query resolves the thread to all of its messages.
 */
export function buildThreadListPayload(now: number = Date.now()): unknown[] {
  return [
    [1, null, null, 0],
    null,
    [1, null, null, null, [null, THREAD_LIST_LIMIT], null, 1],
    [null, 1, now, 0],
    2,
  ];
}

/** The forms a message id takes in the query's answer: as given, its other base, and `msg-f:`. */
function messageIdCandidates(messageId: string): string[] {
  const clean = (messageId || '').trim();
  if (!clean) return [];
  const out = new Set<string>([clean]);
  if (/^[0-9a-f]{16}$/i.test(clean)) {
    try {
      const dec = BigInt('0x' + clean).toString();
      out.add(dec);
      out.add(`msg-f:${dec}`);
    } catch {
      // A malformed hex id falls back to matching the value as given.
    }
  } else if (/^\d{15,20}$/.test(clean)) {
    out.add(`msg-f:${clean}`);
    try {
      out.add(BigInt(clean).toString(16));
    } catch {
      // As above: keep the decimal form alone.
    }
  }
  return [...out];
}

export interface ThreadRefs {
  threadRef: string;
  messageRefs: string[];
}

export type ThreadRefIndex = Map<string, ThreadRefs>;

function collectThreadNodes(node: unknown, out: unknown[][]): void {
  if (!Array.isArray(node)) return;
  if (typeof node[0] === 'string' && /^thread-[a-z]:/.test(node[0])) out.push(node);
  for (const child of node) collectThreadNodes(child, out);
}

function collectMessageRefs(node: unknown, refs: Set<string>): void {
  if (!Array.isArray(node)) return;
  if (
    typeof node[0] === 'string' &&
    /^msg-[a-z]:/.test(node[0]) &&
    !node[0].startsWith('msg-a:bump-') &&
    Array.isArray(node[1])
  ) {
    refs.add(node[0]);
  }
  for (const child of node) collectMessageRefs(child, refs);
}

/**
 * Indexes a thread-list answer by every id a row can be named by.
 *
 * A row reaches the driver as the newest message's Atom id, hex or decimal, so the index
 * carries the thread reference, each message reference, and each 16-hex id in the thread
 * under every form. That is what lets a row the feed named be resolved to all its messages.
 */
export function buildThreadRefIndex(responseBody: string): ThreadRefIndex {
  const index: ThreadRefIndex = new Map();
  let parsed: unknown;
  try {
    parsed = JSON.parse(responseBody);
  } catch {
    return index;
  }
  const threads: unknown[][] = [];
  collectThreadNodes(parsed, threads);
  for (const thread of threads) {
    const refs = new Set<string>();
    collectMessageRefs(thread, refs);
    if (refs.size === 0 || typeof thread[0] !== 'string') continue;
    const entry: ThreadRefs = { threadRef: thread[0], messageRefs: [...refs] };
    index.set(thread[0], entry);
    for (const ref of refs) index.set(ref, entry);
    const text = JSON.stringify(thread);
    for (const match of text.matchAll(/"([0-9a-fA-F]{16})"/g)) {
      const hex = match[1];
      index.set(hex, entry);
      index.set(hex.toLowerCase(), entry);
      try {
        const dec = BigInt('0x' + hex).toString();
        index.set(dec, entry);
        index.set(`msg-f:${dec}`, entry);
      } catch {
        // Not a hex number after all: the string form alone is indexed.
      }
    }
  }
  return index;
}

/** Looks up a thread's references by any id form the row carries. */
export function lookupThreadRefs(index: ThreadRefIndex, messageId: string): ThreadRefs | null {
  for (const candidate of messageIdCandidates(messageId)) {
    const found = index.get(candidate);
    if (found) return found;
  }
  return null;
}

/**
 * Presses Gmail's toolbar refresh control so the open list re-renders.
 *
 * Gmail acts on `mousedown`, so a bare `click()` refreshes nothing, and the press
 * prefers a drawn control over a hidden 0x0 one. The leave events and blur take off the
 * hover class and focus the sequence leaves behind.
 */
export const CLICK_REFRESH_CONTROL = `
const clickRefresh = () => {
  try {
    const selector = ${JSON.stringify(REFRESH_CONTROL_SELECTOR)};
    const controls = Array.from(document.querySelectorAll(selector));
    if (controls.length === 0) return false;

    const isDrawn = (el) => {
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const button = controls.find(isDrawn) || controls[0];

    button.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    button.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
    button.click();
    button.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, cancelable: true }));
    button.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false, cancelable: true }));
    button.blur?.();

    return true;
  } catch {
    return false;
  }
};
`;

/**
 * Presses Gmail's toolbar refresh control in an open WebContents.
 */
export async function pressRefreshControl(wc: Electron.WebContents | undefined): Promise<boolean> {
  if (!wc || wc.isDestroyed()) return false;
  try {
    const refreshed = await wc.executeJavaScript(
      `(() => {\n${CLICK_REFRESH_CONTROL}\nreturn clickRefresh();\n})()`,
    );
    return Boolean(refreshed);
  } catch (err) {
    log.warn(`Could not press the refresh control: ${err}`);
    return false;
  }
}

/** How long a list that would not re-render is retried before the page is reloaded. */
export const REFRESH_ATTEMPT_TIMEOUT_MS = 1500;

/** How often the refresh control is pressed again while that wait runs. */
const RETRY_INTERVAL_MS = 250;

/** How a view was brought back in line with the server after a direct write. */
export type ViewRefresh = 'press' | 'reload' | 'held' | 'none';

/**
 * Whether a page holds work a reload or a route change would destroy, or `undefined` when the
 * page cannot be asked.
 *
 * The caller decides what an unanswerable page means: a refresh treats it as busy and leaves
 * it alone, while routing to a thread treats a dead renderer as nothing to protect.
 */
export async function viewHoldsWork(wc: WebContents): Promise<boolean | undefined> {
  if (wc.isDestroyed()) return undefined;
  try {
    return Boolean(
      await wc.executeJavaScript(`
        (() => {
          if (location.hash.startsWith('#settings')) return true;
          if (document.querySelector('[role="dialog"], [role="alertdialog"]') !== null) return true;
          const active = document.activeElement;
          if (active && (
            active.tagName === 'INPUT' ||
            active.tagName === 'TEXTAREA' ||
            active.isContentEditable ||
            active.getAttribute('role') === 'textbox'
          )) {
            return true;
          }
          // A compose keeps its subject and recipients when focus moves off them, and an
          // empty body is no evidence the draft is empty.
          const typed = document.querySelector(
            'input[name="subjectbox"], div[name="to"] input, div[name="cc"] input, div[name="bcc"] input'
          );
          if (typed && typed.value) return true;
          const textboxes = document.querySelectorAll('div[role="textbox"][contenteditable="true"]');
          for (const box of textboxes) {
            if ((box.textContent || '').trim().length > 0) return true;
          }
          return false;
        })()
      `),
    );
  } catch {
    return undefined;
  }
}

/**
 * Makes an open Gmail view show the new server state after a direct write.
 *
 * Gmail offers no refresh control while a route changes or a dialog is up, so the press is
 * retried and then the view is reloaded, which does not depend on the page's DOM.
 */
export async function refreshGmailView(
  view: WebContentsView,
  deps: {
    press?: (wc: WebContents) => Promise<boolean>;
    waitMs?: number;
    retryMs?: number;
    holdsWork?: (wc: WebContents) => Promise<boolean | undefined>;
  } = {},
): Promise<ViewRefresh> {
  const wc = view.webContents;
  if (wc.isDestroyed()) return 'none';

  const press = deps.press ?? pressRefreshControl;
  const waitMs = deps.waitMs ?? REFRESH_ATTEMPT_TIMEOUT_MS;
  const retryMs = deps.retryMs ?? RETRY_INTERVAL_MS;
  const holdsWork = deps.holdsWork ?? viewHoldsWork;

  const deadline = Date.now() + waitMs;
  do {
    if (await press(wc)) {
      await waitForLoad(wc);
      return 'press';
    }
    if (wc.isDestroyed()) return 'none';
    await delay(Math.min(retryMs, Math.max(0, deadline - Date.now())));
  } while (!wc.isDestroyed() && Date.now() < deadline);

  // An unanswerable page counts as busy: a lost draft costs more than a stale row.
  if ((await holdsWork(wc)) !== false) {
    log.warn('Gmail offered no refresh control and the page may hold work; not reloading it');
    return 'held';
  }

  return reloadView(view, press);
}

/**
 * Reloads the URL a view is on, which re-fetches the list.
 *
 * The press afterwards restores the toolbar state a reload discards.
 */
async function reloadView(
  view: WebContentsView,
  press: (wc: WebContents) => Promise<boolean>,
): Promise<ViewRefresh> {
  const wc = view.webContents;
  if (wc.isDestroyed()) return 'none';

  log.info('Gmail offered no refresh control; reloading the view instead');
  await loadViewUrl(view, wc.getURL());
  if (wc.isDestroyed()) return 'none';

  // The page is settling rather than finished when loadURL resolves, so the press waits for
  // the render Gmail would have started from a click.
  await waitForLoad(wc);
  await press(wc);
  return 'reload';
}

/** Loads a URL in a view and waits for it to settle, without throwing. */
async function loadViewUrl(view: WebContentsView, url: string): Promise<void> {
  const wc = view.webContents;
  if (wc.isDestroyed()) return;
  if (!url.startsWith('https://mail.google.com')) return;
  try {
    await wc.loadURL(url);
  } catch (err) {
    log.warn(`Reloading the Gmail view failed: ${err}`);
  }
  await waitForLoad(wc);
}

/** Resolves when the page has stopped loading, or the wait runs out. */
function waitForLoad(wc: WebContents, timeoutMs = REFRESH_ATTEMPT_TIMEOUT_MS): Promise<void> {
  const contents = wc as unknown as {
    isDestroyed?: () => boolean;
    isLoading?: () => boolean;
    once?: (event: string, listener: () => void) => void;
    off?: (event: string, listener: () => void) => void;
  };
  if (contents.isDestroyed?.() || !contents.isLoading?.() || !contents.once) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      contents.off?.('did-stop-loading', finish);
      contents.off?.('destroyed', finish);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    contents.once?.('did-stop-loading', finish);
    contents.once?.('destroyed', finish);
  });
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}
export interface SyncThreadActionDriverOptions {
  /** The account's partition, where its captured `/sync/` headers live. */
  getAccountContext: (accountId: AccountId) => { partition: string } | undefined;
  /**
   * The account's live view, if it has one. Never builds one.
   *
   * A direct write changes the server without telling Gmail's client, so an open list
   * is pressed to re-render.
   */
  existingView?: (accountId: AccountId) => WebContentsView | undefined;
  /** Test seam: a main-process fetch without a live partition. */
  fetchImpl?: (partition: string, url: string, init: RequestInit) => Promise<Response>;
  /**
   * Gmail's own thread reference and message references for a row, when a cache read has
   * supplied them. Without them the refs are derived from the one Atom id, which names a
   * thread Gmail does not have and is accepted with HTTP 200 while changing nothing.
   */
  resolveRefs?: (
    accountId: AccountId,
    threadId: string,
  ) => { threadRef?: string; messageRefs?: string[] } | undefined;
  /**
   * Decline every direct write so the fallback driver drives the page. Defaults to
   * `--force-dom-actions`, which is what makes the DOM path reachable on a signed-in
   * account whose captured `/sync/` headers are always present.
   */
  forceDom?: boolean;
}

/**
 * Direct triage writes over Google's internal `POST /sync/u/<n>/i/s`.
 *
 * The partition's cookies authenticate the request and the headers captured from the
 * page are replayed, so the write needs no page. A false return sends the action to the
 * DOM driver instead.
 */
/** How long a thread-list answer is reused before a lookup refetches it. */
const THREAD_LIST_TTL_MS = 60_000;

export class SyncThreadActionDriver implements ThreadActionDriver {
  private readonly forceDom: boolean;
  /** Per account: the last thread-list answer and when it arrived. */
  private readonly threadLists = new Map<AccountId, { fetchedAt: number; index: ThreadRefIndex }>();

  constructor(private readonly options: SyncThreadActionDriverOptions) {
    this.forceDom = options.forceDom ?? isDomActionsForced();
  }

  public async perform(
    _view: WebContentsView | undefined,
    accountId: AccountId,
    threadId: string,
    action: TriageAction,
  ): Promise<boolean> {
    const known = this.options.resolveRefs?.(accountId, threadId);
    let threadRef = known?.threadRef;
    let msgRefs = known?.messageRefs?.length ? known.messageRefs : undefined;
    // Only asked when the ledger answered and had no refs: without a resolveRefs seam the
    // driver has no row to consult and keeps the id-derived references.
    if ((!threadRef || !msgRefs) && this.options.resolveRefs) {
      const listed = await this.refsFromThreadList(accountId, threadId);
      if (listed) {
        threadRef = threadRef ?? listed.threadRef;
        msgRefs = msgRefs ?? listed.messageRefs;
      }
    }
    if (!threadRef || !msgRefs?.length) {
      const derived = toThreadReference(threadId);
      threadRef = threadRef ?? derived?.threadRef;
      msgRefs = msgRefs ?? (derived ? [derived.msgRef] : undefined);
    }
    if (!threadRef || !msgRefs?.length) {
      if (!this.forceDom) {
        log.warn(`Cannot resolve thread reference for action ${action}`);
      }
      return false;
    }
    return this.performWithRefs(accountId, threadRef, msgRefs, action);
  }

  /**
   * Runs a mutation with the thread and message references named separately.
   *
   * A multi-message thread has different ids for the two, and the label sits on a
   * message the caller does not choose, so every message reference goes in the mutation.
   */
  public async performWithRefs(
    accountId: AccountId,
    threadRef: string,
    msgRefs: readonly string[],
    action: TriageAction,
  ): Promise<boolean> {
    if (this.forceDom) {
      log.info(`--force-dom-actions: ${action} goes to the DOM driver`);
      return false;
    }

    const payload = buildSyncPayload(action, threadRef, msgRefs);
    if (!payload) {
      log.warn(`Unsupported triage action ${action}`);
      return false;
    }

    const response = await this.postSync(accountId, action, payload);
    if (!response) return false;

    log.info(`Direct ${action} accepted: HTTP ${response.status}`);
    // Not awaited: the write has landed, so nothing the caller does next depends on the
    // page. Awaiting it would hold a triage deep link behind a reload.
    void this.pressRefresh(accountId, action);
    return true;
  }

  /**
   * Gmail's thread and message references for a row the cache could not supply them for.
   *
   * The Atom feed names a thread by its newest message only, and the mutation has to name
   * the message carrying the label, so a cache-less account asks Gmail's own thread list.
   * The answer is kept per account and reused for a minute, and fetched again when the row
   * is not in it, so a triage costs a query only when it needs one.
   */
  private async refsFromThreadList(
    accountId: AccountId,
    threadId: string,
  ): Promise<ThreadRefs | null> {
    const cached = this.threadLists.get(accountId);
    const found = cached ? lookupThreadRefs(cached.index, threadId) : null;
    const fresh = cached !== undefined && Date.now() - cached.fetchedAt < THREAD_LIST_TTL_MS;
    if (found && fresh) return found;

    const response = await this.postSync(accountId, 'thread list', buildThreadListPayload());
    if (!response) return found;
    const index = buildThreadRefIndex(response.text);
    this.threadLists.set(accountId, { fetchedAt: Date.now(), index });
    return lookupThreadRefs(index, threadId) ?? found;
  }

  /**
   * Posts one `/sync/` body and returns the answer when Gmail accepted it.
   *
   * Returns null when the account has no captured headers, the request failed, Gmail
   * refused it, or it answered an `"er"` envelope, so the caller falls back.
   */
  private async postSync(
    accountId: AccountId,
    what: string,
    payload: unknown,
  ): Promise<{ status: number; text: string } | null> {
    const account = this.options.getAccountContext(accountId);
    if (!account) {
      log.info(`No account context for ${accountId}; ${what} cannot go direct`);
      return null;
    }

    const captured = gmailSyncStateFor(account.partition);
    if (!captured) {
      log.info(`No captured /sync/ headers for ${account.partition}; ${what} cannot go direct`);
      return null;
    }

    // Content-Type and X-Google-BTD belong to the request; the rest are the page's own
    // headers, including the XSRF token.
    const headers = {
      ...captured.headers,
      'Content-Type': 'application/json',
      'X-Google-BTD': '1',
    };

    try {
      const response = await this.fetch(account.partition, syncEndpoint(captured.accountIndex), {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        cache: 'no-store',
      });
      const text = await response.text();

      if (!response.ok) {
        log.warn(
          `Direct ${what} refused: HTTP ${response.status} (headers [${headerNames(headers)}])`,
        );
        return null;
      }
      if (text.startsWith('["er"')) {
        log.warn(`Direct ${what} answered an "er" envelope despite HTTP 200`);
        return null;
      }
      return { status: response.status, text };
    } catch (err) {
      log.warn(`Direct ${what} threw: ${err}`);
      return null;
    }
  }

  private fetch(partition: string, url: string, init: RequestInit): Promise<Response> {
    if (this.options.fetchImpl) return this.options.fetchImpl(partition, url, init);
    return session.fromPartition(partition).fetch(url, init);
  }

  /** Refreshes the account's open view, if it has one. No view means nothing is stale. */
  private async pressRefresh(accountId: AccountId, action: TriageAction): Promise<void> {
    const view = this.options.existingView?.(accountId);
    if (!view || view.webContents.isDestroyed()) return;

    const refresh = await refreshGmailView(view);
    if (refresh === 'press' || refresh === 'reload') {
      log.info(`Direct ${action} refreshed the Gmail view by ${refresh}`);
    } else {
      log.warn(`Direct ${action} left the Gmail view unrefreshed (${refresh})`);
    }
  }
}
