import type { WebContents, WebContentsView } from 'electron';
import {
  DOM_DRIVE_PREAMBLE,
  findAccountByIdOrEmail,
  viewIsAlive,
  type AccountId,
  type AccountConfig,
} from '@magic-apps/core';
import { createLogger } from '@magic-apps/core/logger';
import { OPEN_THREAD_ID_PROBE, extractThreadIdFromUrl, isThreadUrl } from '../../lib/thread-url.js';
import {
  MAIL_ACTION_QUEUE_TICK_MS,
  coalesceQueuedMailAction,
  isAccountQueuedMailAction,
  isQueuedMailActionExpired,
  mailActionQueueKey,
  type QueuedMailAction,
} from '../../lib/thread-action-queue.js';
import { withdrawDeliveredBannersForThread } from '../owners/delivered-banners/delivered-banners.js';
import type { TriageAction } from '../../lib/mailbox-types.js';
import { isShowingThread } from '../thread-actions/navigation.js';
import type { BackgroundActionHost } from './background-action-host.js';

const log = createLogger('Accounts');

/** How long Gmail has to render a thread before its ids are read again. */
const OPEN_THREAD_BANNER_SETTLE_MS = 400;

/** Everything a thread action can be asked to do with a thread. */
export type ThreadAction = 'open' | 'archive' | 'trash' | 'markRead' | 'markUnread';

/**
 * The actions, and the subset that leaves the window where it is.
 *
 * Written once because four surfaces reach a thread action: a `magimail://thread/` link, the menu
 * bar popover's open and triage rows, and a notification's buttons. Each used to carry its own
 * hand-written list, and they had already drifted apart, so adding an action meant remembering four
 * places and forgetting one failed silently.
 *
 * Only `open` asks to look at something, which is what makes it the odd one out: it raises the
 * window and changes the account on screen, and triage must not.
 */
export const THREAD_ACTIONS: readonly ThreadAction[] = [
  'open',
  'archive',
  'trash',
  'markRead',
  'markUnread',
];

export const TRIAGE_ACTIONS: readonly ThreadAction[] = THREAD_ACTIONS.filter((a) => a !== 'open');

/** Narrows an untrusted string, from a URL or an RPC, to an action worth running. */
export function asThreadAction(
  value: unknown,
  allowed: readonly ThreadAction[] = THREAD_ACTIONS,
): ThreadAction | undefined {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as ThreadAction)
    : undefined;
}

/**
 * The narrow seam back to the window that owns the pools and the account on screen.
 */
export interface ThreadActionsPort {
  /** The configured accounts. */
  accounts: () => AccountConfig[];
  activeAccountId: () => AccountId | undefined;
  /** The view for an account, if its renderer exists. */
  viewFor: (accountId: AccountId) => WebContentsView | undefined;
  /** Whether the account currently has a live renderer. */
  isAccountLoaded: (accountId: AccountId) => boolean;
  /** Switches the account on screen, honouring this controller's route hold. */
  switchAccount: (accountId: AccountId, options?: { bypassHold?: boolean }) => void;
  /**
   * The source a triage is routed to. `undefined` when no window-owned source answers, in which
   * case the action fails rather than raising a window.
   */
  getMailboxSource: (
    accountId: AccountId,
  ) => { triageThread(threadId: string, action: TriageAction): Promise<boolean> } | undefined;
  /** Raises the window, for an open that asks to be looked at. */
  showWindow: () => void;
  focusWindow: () => void;
  /** The cold-launch thread a launch link named, resolved before the first view builds. */
  pendingInitialThread: () => { accountId: AccountId; threadId: string } | undefined;
  clearPendingInitialThread: () => void;
}

/**
 * Owns the thread actions and the thread popout for the window.
 *
 * One port serves both, because the mail action queue and the popout share the same wake and wait
 * helpers (the background-action host) and the route hold that keeps a thread open's account on
 * screen. The hold is consulted by the window's `switchAccount` through `shouldSwitchNow`.
 */
export class ThreadActionsController {
  /**
   * The account a thread open is keeping on screen until its route lands.
   *
   * A switch during the route detaches the view, and a detached view loses the hash assignment to
   * Gmail's own navigation. The hold defers other switches instead of letting one land mid-route.
   */
  private routeHoldAccountId: AccountId | null = null;
  /** The last switch asked for while a route held another account active. */
  private deferredSwitchAccountId: AccountId | null = null;
  /** Opens run one at a time, so a second cannot take the first one's hold. */
  private openThreadQueue: Promise<void> = Promise.resolve();
  /** Active `observeThreadRenderTiming` cleanup per view, so rapid opens don't stack listeners. */
  private renderTimingCleanups = new WeakMap<WebContentsView, () => void>();
  /** Actions queued while an active editor or compose window is busy. */
  private mailActionQueue: Map<string, QueuedMailAction> = new Map();
  private mailActionTimer: ReturnType<typeof setInterval> | null = null;
  private openThreadBannerTimers: Map<AccountId, ReturnType<typeof setTimeout>> = new Map();

  constructor(
    private readonly port: ThreadActionsPort,
    private readonly actionHost: BackgroundActionHost,
  ) {}

  /**
   * Whether `switchAccount` may switch to `id` now, given any route hold.
   *
   * Owned here rather than in the window because the hold is set and released by a thread open,
   * which lives beside this controller. The window's `switchAccount` asks before it commits.
   */
  public shouldSwitchNow(id: AccountId, bypassHold: boolean): boolean {
    if (!this.routeHoldAccountId) return true;
    if (this.routeHoldAccountId === id) {
      // Switching back to the held account cancels a switch that was waiting.
      this.deferredSwitchAccountId = null;
      return true;
    }
    if (!bypassHold) {
      this.deferredSwitchAccountId = id;
      log.info(
        `Holding ${this.routeHoldAccountId} active until its thread open lands; ` +
          `deferring switch to ${id}`,
      );
      return false;
    }
    // The bypassing switch supersedes whatever was waiting behind the hold.
    this.deferredSwitchAccountId = null;
    return true;
  }

  /** Active render timing cleanup for a view the window released. */
  public releaseView(view: WebContentsView): void {
    this.renderTimingCleanups.get(view)?.();
  }

  /**
   * Releases the window-side state for an account the store no longer has.
   *
   * Nothing here is wiped by the account being gone, so a stale entry stays in memory for the life
   * of the process and, for the queued action, is still drained against a view that no longer
   * exists.
   */
  public dropAccount(accountId: AccountId): void {
    if (this.routeHoldAccountId === accountId) this.routeHoldAccountId = null;
    if (this.deferredSwitchAccountId === accountId) this.deferredSwitchAccountId = null;
    for (const key of [...this.mailActionQueue.keys()]) {
      if (isAccountQueuedMailAction(key, accountId)) this.mailActionQueue.delete(key);
    }
    const bannerTimer = this.openThreadBannerTimers.get(accountId);
    if (bannerTimer) {
      clearTimeout(bannerTimer);
      this.openThreadBannerTimers.delete(accountId);
    }
  }

  /** Releases the queue and the banner timers; the window calls it once on suspend-all. */
  public suspendAll(): void {
    // The mail-action queue is one per window rather than one per view, so it is released here,
    // once, whether or not any account view is still open.
    if (this.mailActionTimer) {
      clearInterval(this.mailActionTimer);
      this.mailActionTimer = null;
    }
    this.mailActionQueue.clear();
    for (const timer of this.openThreadBannerTimers.values()) clearTimeout(timer);
    this.openThreadBannerTimers.clear();
  }

  public queueMailAction(item: QueuedMailAction): void {
    this.mailActionQueue.set(
      mailActionQueueKey(item.accountId, item.messageId, item.action),
      coalesceQueuedMailAction(
        this.mailActionQueue.get(mailActionQueueKey(item.accountId, item.messageId, item.action)),
        item,
      ),
    );
    if (this.mailActionTimer) return;
    this.mailActionTimer = setInterval(
      () => void this.drainMailActionQueue(),
      MAIL_ACTION_QUEUE_TICK_MS,
    );
    this.mailActionTimer.unref?.();
  }

  private async drainMailActionQueue(): Promise<void> {
    const now = Date.now();
    for (const [key, item] of [...this.mailActionQueue.entries()]) {
      if (isQueuedMailActionExpired(item, now)) {
        this.mailActionQueue.delete(key);
        log.warn(`Expired queued ${item.action} on ${item.accountId}; editor remained busy`);
        continue;
      }

      const view = this.port.viewFor(item.accountId);
      if (viewIsAlive(view)) {
        if (await this.actionHost.isBusyEditing(view)) continue;
      }

      this.mailActionQueue.delete(key);
      void this.performThreadAction(item.accountId, item.messageId, item.action);
    }

    if (this.mailActionQueue.size === 0 && this.mailActionTimer) {
      clearInterval(this.mailActionTimer);
      this.mailActionTimer = null;
    }
  }

  /**
   * Act on one named thread, wherever the request came from.
   *
   * The only way to act on a thread that is not the selection on screen. `triggerMailAction` drives
   * Gmail's own toolbar in the active view, so it hits whatever happens to be selected there; this
   * routes the account's view to the thread first, acts, and routes back. A notification button, a
   * `magimail://thread/` URL and the menu bar popover all arrive here.
   *
   * Returns whether the action landed, which `routeAcrossWindow` reads to decide whether the window
   * it built for the action actually served it.
   */
  public async performThreadAction(
    accountId: AccountId,
    messageId: string,
    action: ThreadAction,
  ): Promise<boolean> {
    const targetAccount = findAccountByIdOrEmail(this.port.accounts(), accountId);
    if (!targetAccount) return false;
    const resolvedAccountId = targetAccount.id;

    // Triage fired at a banner or a popover row leaves no other trace: the window does not move
    // and the account on screen does not change, so without this the only evidence any of it ran
    // is the mail itself changing.
    log.info(`Thread action ${action} on ${resolvedAccountId}`);

    // Only opening asks to look at something. The rest is triage fired at a banner or a popover
    // row, so it neither raises the window nor changes which account is on screen. The window is
    // raised before the view is woken: waking loads Gmail again, and leaving the user on a blank
    // window until it finishes is worse than showing the account it is about to switch to.
    if (action === 'open') {
      const startedAt = Date.now();
      const opening = this.openThreadQueue.then(() =>
        this.openThread(resolvedAccountId, messageId, startedAt),
      );
      // The queue survives a rejected open; the caller still sees the rejection.
      this.openThreadQueue = opening.then(
        () => undefined,
        () => undefined,
      );
      return opening;
    }

    // Triage does not wake the account: the mailbox source owns the action.
    const source = this.port.getMailboxSource(resolvedAccountId);
    if (source) {
      return source.triageThread(messageId, action as TriageAction);
    }
    return false;
  }

  /**
   * Opens Gmail's conversation popout by pressing Gmail's own "In new window" control.
   *
   * The popout page is an empty shell that asks the Gmail window which opened it for the thread, so
   * loading its URL in a window of our own stays blank. This routes the account's view to the
   * thread just long enough to click the control, then goes back to the route the view was on. A
   * hash route leaves history behind it, so going back does not reload the document or disturb an
   * open draft.
   */
  public async openThreadPopout(accountId: AccountId, threadId: string): Promise<boolean> {
    const targetAccount = findAccountByIdOrEmail(this.port.accounts(), accountId);
    if (!targetAccount) return false;
    const resolvedAccountId = targetAccount.id;
    const woken = await this.actionHost.wakeForAction(resolvedAccountId);
    if (!woken) return false;
    const { view, release } = woken;

    try {
      const wc = view.webContents;
      if (wc.isDestroyed()) return false;

      const alreadyShowing = await isShowingThread(view, threadId);
      const previousUrl = wc.getURL();
      if (!alreadyShowing) {
        const currentUrl = wc.getURL();
        if (!currentUrl.includes('mail.google.com') || !currentUrl.includes('#')) {
          if (!(await this.actionHost.waitForGmail(view))) return false;
        }
        if (!(await this.assignThreadHash(view, threadId))) return false;
      }

      const popupCreated = new Promise<boolean>((resolve) => {
        let settled = false;
        const finish = (created: boolean): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          wc.off('did-create-window', onCreate);
          resolve(created);
        };
        const onCreate = (): void => finish(true);
        const timer = setTimeout(() => finish(false), 10000);
        timer.unref?.();
        wc.once('did-create-window', onCreate);
      });

      const clicked = await wc
        .executeJavaScript(
          `
          ${DOM_DRIVE_PREAMBLE}
          (async () => {
            const button = await waitUntil(
              () => [...document.querySelectorAll('button[aria-label]')]
                .find((el) => el.getAttribute('aria-label') === 'In new window') || null,
              { timeoutMs: 10000, quietMs: 0, label: 'thread-popout-button' },
            );
            if (!button) return false;
            button.click();
            return true;
          })()
        `,
        )
        .catch(() => false);

      const created = clicked ? await popupCreated : false;
      if (created) {
        await this.withdrawOpenThreadBanners(resolvedAccountId, view, threadId);
      }
      if (!alreadyShowing) {
        await this.restoreThreadRoute(wc, previousUrl);
      }
      return created;
    } finally {
      release();
    }
  }

  /** Returns a view to the route it held before a temporary thread route. */
  private async restoreThreadRoute(wc: WebContents, previousUrl: string): Promise<void> {
    try {
      const previousHash = previousUrl.includes('mail.google.com') ? new URL(previousUrl).hash : '';
      if (previousHash) {
        // Put the old Gmail hash back directly. Gmail's own history can gain entries while the
        // thread route settles, so going back is not reliable.
        await wc.executeJavaScript(`location.hash = ${JSON.stringify(previousHash)}`);
        return;
      }
      if (previousUrl.includes('mail.google.com')) {
        await wc.loadURL(previousUrl);
      }
    } catch {
      if (!wc.isDestroyed() && previousUrl.includes('mail.google.com')) {
        await wc.loadURL(previousUrl).catch(() => {});
      }
    }
  }

  /**
   * Open one thread, waking a suspended view straight to the thread URL or hash-routing an
   * already-loaded view so open composes stay intact.
   */
  private async openThread(
    accountId: AccountId,
    messageId: string,
    startedAt: number,
  ): Promise<boolean> {
    this.port.showWindow();
    this.port.focusWindow();

    const wasLoaded = this.port.isAccountLoaded(accountId);
    const threadUrl = `https://mail.google.com/mail/u/0/#inbox/${messageId}`;
    const pending = this.port.pendingInitialThread();
    const matchedInitialThread =
      pending?.accountId === accountId && pending?.threadId === messageId;
    // Always consume any pending cold-launch thread marker on the first open so a different open
    // cannot leave it armed for a later unrelated navigation.
    this.port.clearPendingInitialThread();

    this.routeHoldAccountId = accountId;
    try {
      if (!wasLoaded) {
        const woken = await this.actionHost.wakeForAction(accountId, false, {
          initialUrl: threadUrl,
        });
        if (!woken) return false;
        try {
          this.port.switchAccount(accountId);
          log.info(
            `Opened thread on ${accountId} in ${Date.now() - startedAt} ms (woken directly)`,
          );
          this.observeThreadRenderTiming(woken.view, accountId, startedAt);
          await this.withdrawOpenThreadBanners(accountId, woken.view, messageId);
          return true;
        } finally {
          woken.release();
        }
      }

      this.port.switchAccount(accountId);
      const view = this.port.viewFor(accountId);
      if (!viewIsAlive(view)) return false;

      if (matchedInitialThread) {
        log.info(`Opened thread on ${accountId} in ${Date.now() - startedAt} ms (cold launch)`);
        this.observeThreadRenderTiming(view, accountId, startedAt);
        await this.withdrawOpenThreadBanners(accountId, view, messageId);
        return true;
      }

      if (await isShowingThread(view, messageId)) {
        log.info(
          `Opened thread on ${accountId} in ${Date.now() - startedAt} ms (already on screen)`,
        );
        await this.withdrawOpenThreadBanners(accountId, view, messageId);
        return true;
      }

      // Only wait for Gmail's shell and hash router when the page has not reached a routed Gmail
      // URL yet. Once on mail.google.com/#..., wc.isLoading() can stay true for 10+ seconds during
      // background XHR/sync fetches even while location.hash routing works.
      const currentUrl = view.webContents.getURL();
      if (!currentUrl.includes('mail.google.com') || !currentUrl.includes('#')) {
        if (!(await this.actionHost.waitForGmail(view))) {
          log.info(`Dropped open on ${accountId}: Gmail was not showing when the route was due`);
          return false;
        }
      }

      const routed = await this.assignThreadHash(view, messageId);
      if (!routed) {
        log.info(`Dropped open on ${accountId}: editor or dialog is active`);
        return false;
      }
      log.info(`Opened thread on ${accountId} in ${Date.now() - startedAt} ms`);
      this.observeThreadRenderTiming(view, accountId, startedAt);
      await this.withdrawOpenThreadBanners(accountId, view, messageId);
      return true;
    } finally {
      this.releaseRouteHold();
    }
  }

  /** Lift the hold and apply whichever switch was waiting behind it. */
  private releaseRouteHold(): void {
    this.routeHoldAccountId = null;
    const deferred = this.deferredSwitchAccountId;
    this.deferredSwitchAccountId = null;
    if (!deferred || deferred === this.port.activeAccountId()) return;
    if (!this.port.accounts().some((a) => a.id === deferred)) return;
    this.port.switchAccount(deferred);
  }

  /**
   * Removes delivered banners for an opened thread, reading the URL and the rendered thread so
   * canonical URL ids still match.
   */
  private async withdrawOpenThreadBanners(
    accountId: AccountId,
    view: WebContentsView | undefined,
    requestedId?: string,
  ): Promise<void> {
    const identifiers: string[] = [];
    if (requestedId) identifiers.push(requestedId);
    if (viewIsAlive(view)) {
      const wc = view.webContents;
      if (!wc.isDestroyed()) {
        const url = wc.getURL();
        if (isThreadUrl(url)) {
          const urlId = extractThreadIdFromUrl(url);
          if (urlId) identifiers.push(urlId);
          // A page still loading has not drawn the conversation yet; the next navigation or title
          // event asks once it has, rather than waiting for the load.
          if (!wc.isLoading()) {
            try {
              const observed = await wc.executeJavaScript(OPEN_THREAD_ID_PROBE);
              if (Array.isArray(observed)) {
                for (const value of observed) {
                  if (typeof value === 'string' && value.trim()) identifiers.push(value);
                }
              }
            } catch {
              // A page mid-navigation cannot be asked; the next event asks again.
            }
          }
        } else if (!requestedId) {
          return;
        }
      }
    }
    if (identifiers.length === 0) return;
    withdrawDeliveredBannersForThread(
      accountId,
      identifiers,
      requestedId ? 'open' : 'window navigation',
    );
  }

  /** Removes a thread's banners when its view lands, and again after Gmail renders it. */
  public onViewThreadNavigation(accountId: AccountId, view: WebContentsView, url?: string): void {
    const currentUrl = url ?? view.webContents.getURL();
    if (!isThreadUrl(currentUrl)) return;
    void this.withdrawOpenThreadBanners(accountId, view).catch(() => {});
    const existing = this.openThreadBannerTimers.get(accountId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.openThreadBannerTimers.delete(accountId);
      if (!viewIsAlive(view)) return;
      void this.withdrawOpenThreadBanners(accountId, view).catch(() => {});
    }, OPEN_THREAD_BANNER_SETTLE_MS);
    timer.unref?.();
    this.openThreadBannerTimers.set(accountId, timer);
  }

  /**
   * Hash-navigates an already-loaded Gmail view to a thread without reloading, refusing to clobber
   * an active compose, reply, or settings view.
   */
  private async assignThreadHash(view: WebContentsView, threadId: string): Promise<boolean> {
    const wc = view.webContents;
    if (wc.isDestroyed()) return false;
    try {
      const routed = await wc.executeJavaScript(`
        (() => {
          // Guard against routing out from under an active editor, compose or settings
          if (location.hash.startsWith('#settings')) return false;
          if (document.querySelector('[role="dialog"], [role="alertdialog"]') !== null) return false;
          const active = document.activeElement;
          if (active && (
            active.tagName === 'INPUT' ||
            active.tagName === 'TEXTAREA' ||
            active.isContentEditable ||
            active.getAttribute('role') === 'textbox'
          )) {
            return false;
          }
          const textboxes = document.querySelectorAll('div[role="textbox"][contenteditable="true"]');
          for (const box of textboxes) {
            if ((box.textContent || '').trim().length > 0) return false;
          }

          location.hash = '#inbox/' + ${JSON.stringify(threadId)};
          return true;
        })();
      `);
      return routed !== false;
    } catch {
      return false;
    }
  }

  /**
   * Logs when Gmail updates the page title on a thread route without blocking `openThread`.
   */
  private observeThreadRenderTiming(
    view: WebContentsView,
    accountId: AccountId,
    startedAt: number,
  ): void {
    const wc = view.webContents;
    if (wc.isDestroyed()) return;

    this.renderTimingCleanups.get(view)?.();

    let done = false;
    const cleanup = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (this.renderTimingCleanups.get(view) === cleanup) {
        this.renderTimingCleanups.delete(view);
      }
      wc.off('page-title-updated', onTitle);
      wc.off('destroyed', cleanup);
    };
    const onTitle = (_event: Electron.Event, title?: string) => {
      if (wc.isDestroyed() || !isThreadUrl(wc.getURL())) return;
      const effectiveTitle = title || wc.getTitle();
      if (
        !effectiveTitle ||
        effectiveTitle === 'Gmail' ||
        /^Inbox(?:\s*\(\d+\))?(?:\s*-|$)/i.test(effectiveTitle)
      ) {
        return;
      }
      log.info(`Thread rendered on ${accountId} in ${Date.now() - startedAt} ms`);
      cleanup();
    };
    const timer = setTimeout(cleanup, 15000);
    timer.unref?.();
    this.renderTimingCleanups.set(view, cleanup);
    wc.on('page-title-updated', onTitle);
    wc.once('destroyed', cleanup);
  }
}
