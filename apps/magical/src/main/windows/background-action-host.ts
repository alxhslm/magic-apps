import type { BaseWindow, WebContentsView } from 'electron';
import { viewIsAlive, type AccountId, type RendererPool } from '@magic-apps/core';
import { createLogger } from '@magic-apps/core/logger';
import { CALENDAR_BASE_URL, CALENDAR_LOGIN_URL } from '../../lib/constants.js';
import { layoutCalendarView } from '../../lib/window-layout.js';
import {
  calendarDatePath,
  calendarPathForDate,
  pathnameOf,
  parseCalendarRoute,
  viewModeForPath,
  type ViewMode,
} from '../../lib/calendar-routes.js';
import type { DomActionHost } from '../calendar-actions/dom-driver.js';
import type { CalendarAccount } from '../owners/accounts/accounts.js';

const log = createLogger('Accounts');

/** The narrow seam back to the window that owns the accounts and the pool. */
export interface BackgroundActionHostPort {
  /** Whether the account is still configured. */
  hasAccount(accountId: AccountId): boolean;
  /** The account on screen, which an action with no explicit target applies to. */
  activeAccountId(): AccountId | undefined;
  /** The mode an account was last seen in, for an action on a suspended view. */
  viewMode(accountId: AccountId): ViewMode;
  /** The account's view if it is awake. */
  viewFor(accountId: AccountId): WebContentsView | undefined;
  /** Opens an event's editor in a window of its own. */
  openEditorWindow(accountId: AccountId, eid: string): boolean;
  /** The window the views attach to. */
  mainWindow(): BaseWindow;
  /** The window's renderer pool, which owns wake, attach and the suspend timers. */
  pool: RendererPool<CalendarAccount, WebContentsView>;
  /** Puts one account on screen and takes every other off it. */
  switchTo(accountId: AccountId): void;
  /** Whether loaded accounts follow the active account's date and timeframe. */
  keepAccountsOnSameDate(): boolean;
  /** The last-reported week-start key for an account. */
  lastChipTimeframeFor(accountId: AccountId): string | undefined;
  /** The active view's route, preferring the URL on screen over the last report. */
  currentActiveRoute(): { timeframe: string; dateStr: string } | undefined;
  /** Moves a loaded background account to a path once its page is idle. */
  navigateIfIdle(view: WebContentsView, path: string): Promise<boolean>;
  /** Hides the window after a panel action, logging the reason for it. */
  hideWindow(): void;
  /** The settings that decide whether the background view is given a sidebar. */
  loadSettings(): { sidebarVisible: boolean };
}

/**
 * Wakes an account's view for an action that arrives while that account is off
 * screen or its renderer has been released.
 *
 * It runs one action against the account at a time, serialising the account's
 * actions so two cannot fight over the same page. For a panel action it puts
 * the account on screen first, and when the action is done it restores the
 * window's previous account and visibility. The window owns the pool and the
 * active account; this owns the ordering, the waits and the resume URL policy.
 */
export class BackgroundActionHost implements DomActionHost {
  /** Serialisation queues for background actions per account, avoiding overlapping DOM mutations. */
  private readonly actionQueues = new Map<string, Promise<unknown>>();
  /**
   * Serialises the panel actions that put an account on screen: one window shows one
   * account, so concurrent actions would switch it out from under each other.
   */
  private onScreenActionQueue: Promise<unknown> = Promise.resolve();
  /** Latest pending date-lock route per account, so rapid moves coalesce to the newest. */
  private readonly pendingDateLockPaths = new Map<string, string>();
  /** Accounts whose date-lock worker is already draining their pending route. */
  private readonly dateLockWorkers = new Set<AccountId>();

  constructor(private readonly port: BackgroundActionHostPort) {}

  /**
   * Drops this host's per-account state for one the store no longer has.
   *
   * The window calls this when an account is removed: the queues would otherwise keep a
   * dead account's slot until the next action coalesced onto or read it.
   */
  public forgetAccount(accountId: AccountId): void {
    this.actionQueues.delete(accountId);
    this.pendingDateLockPaths.delete(accountId);
  }

  public hasAccount(accountId: AccountId): boolean {
    return this.port.hasAccount(accountId);
  }

  public activeAccountId(): AccountId | undefined {
    return this.port.activeAccountId();
  }

  public viewMode(accountId: AccountId): ViewMode {
    return this.port.viewMode(accountId);
  }

  public viewFor(accountId: AccountId): WebContentsView | undefined {
    return this.port.viewFor(accountId);
  }

  public openEditorWindow(accountId: AccountId, eid: string): boolean {
    return this.port.openEditorWindow(accountId, eid);
  }

  /**
   * Serialises background actions on an account's view.
   *
   * Multiple actions on the same account (for instance, responding to two rapid alerts or
   * deleting during an RSVP retry) must not fight over view attachment, history routing,
   * or previous-path restoration.
   */
  public async withActionLock<T>(
    accountId: AccountId,
    actionName: string,
    actionFn: () => Promise<T>,
  ): Promise<T> {
    const previous = this.actionQueues.get(accountId);
    let release: () => void = () => {};
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.actionQueues.set(
      accountId,
      previous ? previous.then(() => current).catch(() => current) : current,
    );

    if (previous) {
      await previous.catch(() => {});
    }
    try {
      return await actionFn();
    } finally {
      release();
      if (this.actionQueues.get(accountId) === current) {
        this.actionQueues.delete(accountId);
      }
    }
  }

  /**
   * Puts an account on screen for a panel action, and returns the undo.
   *
   * Calendar animates the event panel in, and a page that is not on screen runs no
   * animation frames: a background view clicks the chip and then waits for a control that
   * never renders. A hidden window's page is hidden too, so the window is shown without
   * focus first. The sync API is the normal path, so this is rare. A failure is logged and
   * leaves the action to fail on the page it has.
   */
  public async withAccountOnScreen(accountId: AccountId): Promise<() => void> {
    try {
      return await this.bringOnScreenForPanelAction(accountId);
    } catch (err) {
      log.warn(`Could not bring ${accountId} on screen for its panel action: ${err}`);
      return () => {};
    }
  }

  private async bringOnScreenForPanelAction(accountId: AccountId): Promise<() => void> {
    const previous = this.onScreenActionQueue;
    let releaseQueue: () => void = () => {};
    const current = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    this.onScreenActionQueue = previous.then(() => current).catch(() => current);
    await previous.catch(() => {});

    const previousAccountId = this.activeAccountId();
    const wasActive = accountId === previousAccountId;
    const windowWasVisible = this.port.pool.isWindowVisible();
    let switched = false;

    try {
      if (!windowWasVisible) this.port.mainWindow().showInactive();
      // Even the active account's view may have been released while the window was hidden.
      this.port.switchTo(accountId);
      switched = this.activeAccountId() === accountId;
    } catch (err) {
      releaseQueue();
      throw err;
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      try {
        // Leave the user where they are if they switched during the action.
        const userMovedOn = switched && this.activeAccountId() !== accountId;
        if (!wasActive && switched && !userMovedOn && previousAccountId) {
          this.port.switchTo(previousAccountId);
        }
        if (!windowWasVisible && !userMovedOn && this.port.pool.isWindowVisible()) {
          this.port.hideWindow();
        }
      } finally {
        releaseQueue();
      }
    };
  }

  /**
   * Attach a view to the window for the length of a background action, and return the
   * undo.
   *
   * Answering an invitation or deleting an event happens in an account the user is not
   * looking at, and `switchAccount` detaches every view but the one on screen. A view
   * with no parent lays out at nothing however its bounds are set, and Calendar draws
   * for the size it is given: no event chip and no RSVP control exist in a viewport of
   * zero, so the action finds nothing to click.
   *
   * It goes in at the bottom of the stack with the same bounds as the account on
   * screen, and is kept hidden while it is there. Those bounds let the renderer lay
   * out at the window's size, but the view contributes nothing to the screen: one
   * calendar is never drawn over another, even while the page above it is still
   * transparent before its first paint.
   */
  private attachForBackgroundAction(view: WebContentsView, accountId: AccountId): () => void {
    // A view that is already attached is left where it is: that is the account on
    // screen, normally. It is not attached while the window is hidden, though — the
    // active account is suspended then too — so a detached view is attached below
    // whichever account it is.
    if (this.port.mainWindow().contentView.children.includes(view)) return () => {};

    const [width, height] = this.port.mainWindow().getContentSize();
    const settings = this.port.loadSettings();
    view.setBounds(
      layoutCalendarView(width, height, {
        sidebarVisible: settings.sidebarVisible,
      }),
    );
    if (typeof view.setVisible === 'function') {
      view.setVisible(false);
    }
    this.port.mainWindow().contentView.addChildView(view, 0);
    log.info(
      `Attached view for background action on account ${accountId} at index 0 (${this.port.pool.attachedSummary()})`,
    );

    return () => {
      if (!viewIsAlive(view)) return;
      // The user may have switched to this account while the action ran.
      if (accountId === this.activeAccountId()) {
        if (typeof view.setVisible === 'function') {
          view.setVisible(true);
        }
        return;
      }
      if (this.port.mainWindow().contentView.children.includes(view)) {
        this.port.mainWindow().contentView.removeChildView(view);
        log.info(
          `Detached view for background action on account ${accountId} (${this.port.pool.attachedSummary()})`,
        );
      }
      if (typeof view.setVisible === 'function') {
        view.setVisible(true);
      }
    };
  }

  /** The renderer an action needs, waking a suspended account behind it. */
  public wake(
    accountId: AccountId,
    waitForLoad = true,
    destinationDate?: Date,
  ): Promise<{ view: WebContentsView; release: () => void } | undefined> {
    return this.port.pool.wakeForAction(accountId, {
      loginUrl: CALENDAR_LOGIN_URL,
      transformSuspendedUrl: destinationDate
        ? (url) => this.resolveResumeUrl(accountId, url, destinationDate)
        : undefined,
      attachForAction: (view) => this.attachForBackgroundAction(view, accountId),
      waitForLoad: waitForLoad ? (view) => this.waitForPage(view) : undefined,
    });
  }

  public resolveResumeUrl(
    accountId: AccountId,
    url: string,
    destinationDate?: Date,
    lockedRoute?: { timeframe: string; dateStr: string },
  ): string {
    if (destinationDate) {
      if (!url.startsWith(`${CALENDAR_BASE_URL}/calendar/`)) return url;
      const targetPath = calendarDatePath(
        pathnameOf(url),
        destinationDate,
        this.port.lastChipTimeframeFor(accountId),
      );
      return `${CALENDAR_BASE_URL}${targetPath}`;
    }

    const route = lockedRoute ?? this.port.currentActiveRoute();
    if (!this.port.keepAccountsOnSameDate() || !route) return url;
    const currentPath = url.startsWith(`${CALENDAR_BASE_URL}/calendar/`)
      ? pathnameOf(url)
      : '/calendar/u/0/r';
    const targetPath = calendarPathForDate(currentPath, route.timeframe, route.dateStr);
    if (!targetPath) {
      log.warn(
        `Date lock: cannot build a resume route for ${accountId} from ${url} ` +
          `(${route.timeframe} ${route.dateStr})`,
      );
      return url;
    }
    log.info(`Date lock: opening ${accountId} on ${targetPath}`);
    return `${CALENDAR_BASE_URL}${targetPath}`;
  }

  /**
   * Moves one loaded background account to the active account's timeframe and date.
   *
   * Skipped while the account holds an unsaved draft; the next active move tries again.
   * Serialised with that account's other background actions so a route cannot interleave
   * with an RSVP or delete. The window's date-lock orchestration calls this for each
   * background account when the active one reports a new route.
   */
  public navigateAccount(accountId: AccountId, timeframe: string, dateStr: string): void {
    const view = this.port.pool.view(accountId);
    if (!this.port.pool.isAccountLoaded(accountId) || !viewIsAlive(view)) {
      this.pendingDateLockPaths.delete(accountId);
      log.info(`Date lock: ${accountId} is not loaded; it will open on the locked date when shown`);
      return;
    }
    const currentPath = pathnameOf(view.webContents.getURL());
    if (viewModeForPath(currentPath) === 'tasks' || !parseCalendarRoute(currentPath)) {
      log.info(`Date lock: leaving ${accountId} alone on ${currentPath ?? 'an unknown route'}`);
      return;
    }
    const path = calendarPathForDate(currentPath, timeframe, dateStr);
    if (!path) {
      log.warn(
        `Date lock: cannot route ${accountId} from ${currentPath} to ${timeframe} ${dateStr}`,
      );
      return;
    }

    this.pendingDateLockPaths.set(accountId, path);
    if (this.dateLockWorkers.has(accountId)) return;
    this.dateLockWorkers.add(accountId);

    void this.withActionLock(accountId, 'date-lock', async () => {
      try {
        while (true) {
          const target = this.pendingDateLockPaths.get(accountId);
          if (!target) break;
          this.pendingDateLockPaths.delete(accountId);

          const current = this.port.pool.view(accountId);
          if (!this.port.pool.isAccountLoaded(accountId) || !viewIsAlive(current)) {
            log.info(
              `Date lock: ${accountId} unloaded before it could move; it will catch up when shown`,
            );
            break;
          }
          if (pathnameOf(current.webContents.getURL()) === target) {
            log.info(`Date lock: ${accountId} is already on ${target}`);
            continue;
          }
          const moved = await this.port.navigateIfIdle(current, target);
          if (moved) {
            log.info(`Date lock: moved ${accountId} to ${target}`);
          } else {
            log.info(
              `Date lock: left ${accountId} on ${pathnameOf(current.webContents.getURL()) ?? 'an unknown route'} (busy or route failed)`,
            );
          }
        }
      } finally {
        this.dateLockWorkers.delete(accountId);
      }
    }).catch((err) => {
      log.warn(`Could not move account ${accountId} to the active account's date:`, err);
    });
  }

  /**
   * Waits for the document to finish loading, without assuming which route it is on.
   *
   * `waitForCalendar` asks for a grid, which the search and editor routes do not have;
   * a toolbar action can run on any of them. This is the floor every action needs.
   */
  public async waitForPage(view: WebContentsView, timeoutMs = 15_000): Promise<boolean> {
    const wc = view.webContents;
    if (wc.isDestroyed()) return false;
    if (!wc.isLoading()) return true;

    return new Promise<boolean>((resolve) => {
      const done = (loaded: boolean) => {
        clearTimeout(timer);
        wc.off('did-stop-loading', onStop);
        wc.off('did-fail-load', onFail);
        wc.off('destroyed', onStop);
        resolve(loaded && !wc.isDestroyed());
      };
      const onStop = () => done(true);
      // A failed load stops loading too, so it needs its own answer rather than waiting out
      // the DOM poll behind it.
      const onFail = () => done(false);
      // The timeout path detaches as well, or a view that never loads keeps all three
      // listeners for the life of the window.
      const timer = setTimeout(() => done(false), timeoutMs);
      timer.unref?.();
      wc.once('did-stop-loading', onStop);
      wc.once('did-fail-load', onFail);
      wc.once('destroyed', onStop);
    });
  }
}
