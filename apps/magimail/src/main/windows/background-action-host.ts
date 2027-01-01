import type { BaseWindow, WebContentsView } from 'electron';
import { DOM_DRIVE_PREAMBLE, viewIsAlive, type AccountId } from '@magic-apps/core';
import { GMAIL_LOGIN_URL } from '../../lib/constants.js';
import {
  backgroundActionBounds,
  BACKGROUND_ACTION_RESET_BOUNDS,
} from '../../lib/background-action.js';
import { viewHoldsWork } from '../thread-actions/sync-driver.js';
import { createLogger } from '@magic-apps/core/logger';

const log = createLogger('Accounts');

/** The narrow seam back to the window that owns the views. */
export interface BackgroundActionHostPort {
  mainWindow: () => BaseWindow;
  activeAccountId: () => AccountId | undefined;
  /** The window's renderer pool, which owns wake, attach and the suspend timers. */
  wakeForAction: (
    accountId: AccountId,
    options: {
      loginUrl: string;
      initialUrl?: string;
      attachForAction: (view: WebContentsView) => () => void;
      waitForLoad?: (view: WebContentsView) => Promise<boolean>;
      waitForReady?: (view: WebContentsView) => Promise<void>;
    },
  ) => Promise<{ view: WebContentsView; release: () => void } | undefined>;
  /** Names the views on the window, for the background-action attach and detach logs. */
  attachedSummary: () => string;
  /** Reapplies normal layout when a background view becomes the account on screen. */
  updateLayout: () => void;
}

/**
 * Wakes an account's view for a background action and puts it back afterwards.
 *
 * Every entry point that drives a view an action reached arrives here: wake the
 * renderer through the pool, lay the view out at the window's size while it is
 * hidden, and wait for Gmail to be ready before handing it over. The window
 * owns the pool and the visible layout; this owns the ordering and the waits.
 */
export class BackgroundActionHost {
  constructor(private readonly port: BackgroundActionHostPort) {}

  /** The renderer an action needs, waking a suspended account behind it. */
  public wakeForAction(
    accountId: AccountId,
    waitForLoad = true,
    options?: { initialUrl?: string },
  ): Promise<{ view: WebContentsView; release: () => void } | undefined> {
    return this.port.wakeForAction(accountId, {
      loginUrl: GMAIL_LOGIN_URL,
      initialUrl: options?.initialUrl,
      attachForAction: (view) => this.sizeForBackgroundAction(view, accountId),
      waitForLoad: waitForLoad ? (view) => this.waitForGmail(view) : undefined,
      waitForReady: (view) => {
        const currentUrl = view.webContents.getURL();
        if (currentUrl.includes('mail.google.com') && currentUrl.includes('#')) {
          return Promise.resolve();
        }
        return this.waitForViewReady(view);
      },
    });
  }

  /** Whether the view holds work a background route change would interrupt. */
  public async isBusyEditing(view: WebContentsView): Promise<boolean> {
    // A page that cannot be asked is treated as free: routing to a thread needs no guard.
    return (await viewHoldsWork(view.webContents)) === true;
  }

  /**
   * Give a view a real viewport for the length of a background action.
   *
   * Returns the undo. The account on screen is left alone: it is already sized, and
   * moving it would move what the user is looking at.
   *
   * Sizing is not enough on its own. `switchAccount` detaches every view but the
   * active one, and a view with no parent has nothing to lay out in, so it has to be
   * attached as well. It is inserted at the bottom of the stack, given the same rect
   * as the account on screen and kept hidden while it is there: it still gets the
   * full-width layout Gmail needs to render a thread toolbar, but one account's mail
   * is never drawn across another's, not even while the page above it is still
   * transparent before its first paint. Placing it beside the window instead does not
   * work; bounds outside the parent are clipped back to nothing.
   *
   * The view stays hidden while the action runs, so the page throttles as a
   * background tab does; the waits in `packages/core/src/dom.ts` lean on a
   * MutationObserver and a 50 ms poll, which is the part that slows down.
   */
  private sizeForBackgroundAction(view: WebContentsView, accountId: AccountId): () => void {
    // The account on screen is normally already attached and sized, so there is
    // nothing to do. It is not attached while the window is hidden, though: the
    // active account is suspended then too, and a woken one needs the same
    // treatment as any other background view.
    if (
      accountId === this.port.activeAccountId() &&
      this.port.mainWindow().contentView.children.includes(view)
    ) {
      return () => {};
    }

    const [width, height] = this.port.mainWindow().getContentSize();
    const wasAttached = this.port.mainWindow().contentView.children.includes(view);
    if (!wasAttached) {
      if (typeof view.setVisible === 'function') {
        view.setVisible(false);
      }
      this.port.mainWindow().contentView.addChildView(view, 0);
      log.info(
        `Attached view for background action on account ${accountId} at index 0 (${this.port.attachedSummary()})`,
      );
    }
    view.setBounds(backgroundActionBounds(width, height));

    return () => {
      if (!viewIsAlive(view)) return;
      // The user may have switched to this account while the action ran, in which
      // case it is now the one on screen and the normal layout owns it.
      if (accountId === this.port.activeAccountId()) {
        if (typeof view.setVisible === 'function') {
          view.setVisible(true);
        }
        this.port.updateLayout();
        return;
      }
      if (!wasAttached && this.port.mainWindow().contentView.children.includes(view)) {
        this.port.mainWindow().contentView.removeChildView(view);
        log.info(
          `Detached view for background action on account ${accountId} (${this.port.attachedSummary()})`,
        );
      }
      if (typeof view.setVisible === 'function') {
        view.setVisible(true);
      }
      view.setBounds(BACKGROUND_ACTION_RESET_BOUNDS);
    };
  }

  private waitForViewReady(view: WebContentsView, timeoutMs = 10000): Promise<void> {
    const wc = view.webContents;
    if (wc.isDestroyed() || !wc.isLoading()) return Promise.resolve();

    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        wc.off('did-stop-loading', finish);
        wc.off('destroyed', finish);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      timer.unref?.();
      wc.once('did-stop-loading', finish);
      wc.once('destroyed', finish);
    });
  }

  public async waitForGmail(view: WebContentsView, timeoutMs = 15000): Promise<boolean> {
    const wc = view.webContents;
    if (wc.isDestroyed()) return false;

    if (!wc.getURL().includes('mail.google.com')) {
      const loaded = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), timeoutMs);
        timer.unref?.();
        const finish = () => {
          clearTimeout(timer);
          wc.off('did-stop-loading', finish);
          wc.off('destroyed', finish);
          resolve(!wc.isDestroyed());
        };
        wc.once('did-stop-loading', finish);
        wc.once('destroyed', finish);
      });
      if (!loaded) return false;
    }

    // The wait runs in the page, so readiness is seen as it happens rather than sampled
    // from here every 100 ms. Gmail still navigates under it — an account resuming
    // redirects once it has a session — which tears down the context and rejects the
    // call, so an exception re-enters with whatever budget is left instead of giving up.
    const deadline = Date.now() + timeoutMs;
    while (!wc.isDestroyed()) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      try {
        return await wc.executeJavaScript(`
          ${DOM_DRIVE_PREAMBLE}
          (async () => Boolean(await waitUntil(
            () => location.hash.length > 1 && resolveOrdered(['[role="main"]', '[gh="cm"]']) !== null,
            { timeoutMs: ${remaining}, quietMs: 0, label: 'gmail-ready' },
          )))()
        `);
      } catch {
        if (wc.isDestroyed()) return false;
        if (wc.isLoading()) {
          await this.waitForViewReady(view, Math.max(0, deadline - Date.now()));
        } else {
          await new Promise((resolve) => {
            const timer = setTimeout(resolve, 100);
            timer.unref?.();
          });
        }
      }
    }
    return false;
  }
}
