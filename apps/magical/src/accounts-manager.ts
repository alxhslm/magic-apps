import {
  app,
  BaseWindow,
  WebContentsView,
  clipboard,
  ipcMain,
  nativeTheme,
  session,
  webFrameMain,
  type WebFrameMain,
} from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import {
  AccountChrome,
  configureGoogleSession,
  isNetworkLoadFailure,
  RendererPool,
  SUSPEND_NEVER,
  viewIsAlive,
  findAccountByIdOrEmail,
  type SettingsStore,
  type AccountId,
} from '@magic-apps/core';
import { createLogger, redactUrl } from '@magic-apps/core/logger';
import {
  CALENDAR_BASE_URL,
  CALENDAR_LIST_CHANNEL,
  GCAL_EVENT_SELECTION_CHANNEL,
  GCAL_GRID_SCROLL_CHANNEL,
  GCAL_EDIT_WINDOW_CHANNEL,
  GCAL_VIEW_MODE_CHANNEL,
  CALENDAR_LOGIN_URL,
  TITLEBAR_HEIGHT,
} from './constants.js';
import { layoutCalendarView, SIDEBAR_WIDTH } from './window-layout.js';
import { uiString } from './strings.js';
import { getCalendarCss, getCalendarSubframeCss, isCalendarSubframeUrl } from './calendar-css.js';
import {
  buildEventLink,
  decodeEid,
  eventEid,
  extractEid,
  shareableEid,
  shareableEventLink,
  shareableWebEventLink,
} from './event-links.js';
import type { NormalizedCalendarEvent } from './calendar-decoder.js';
import { showNativeSharingPicker } from './native-toolbar.js';
import { isEditableEid, openEventEditWindow } from './event-edit-window.js';
import { isInternalUrl, openExternalUrl, withoutQuery } from './links.js';
import { createAccount, saveAccounts, type CalendarAccount } from './accounts.js';
import { DOMCalendarMetadataProvider } from './calendar-provider.js';
import { observeCalendarIds } from './calendar-identity.js';
import { observeSyncState } from './calendar-sync-state.js';
import { mergeCalendarList, resolveCalendarList, type RawCalendar } from './calendar-list.js';
import { loadSettings, saveSetting } from './settings-store.js';
import { preparePane, releaseDebugger, runImport, type IcsImportOutcome } from './ics-import.js';
import {
  prepareWebcalPane,
  runWebcalSubscription,
  type WebcalSubscriptionOutcome,
} from './webcal-import.js';
import {
  createCalendarActionDriver,
  type CalendarActionDriver,
  type DomCalendarActionDriver,
  type RsvpResponse,
  type RsvpTiming,
} from './calendar-actions/index.js';
import {
  calendarDatePath,
  calendarPathForDate,
  eventIdFromRoute,
  isChipTimeframe,
  pathnameOf,
  viewModeForPath,
  parseCalendarRoute,
  type ViewMode,
} from './calendar-routes.js';

export type { ViewMode };

const log = createLogger('Accounts');

/** The narrow settings seam the shared account chrome reads. */
const chromeSettings: SettingsStore = { loadSettings, saveSetting };

export { SUSPEND_NEVER };

/** Why an RSVP did or did not land. `busy` is retryable; `failed` is not. */
export type RsvpOutcome = 'ok' | 'busy' | 'failed';

/**
 * How far following a link got.
 *
 * `routed` is the useful middle: the view is on the event's day, which is most of what
 * the user wanted, so it is worth leaving them there rather than loading a URL over it.
 */
export type RevealOutcome = 'revealed' | 'routed' | 'popped' | 'failed';

/** The event id inside an eid, for a log line: an eid also carries the calendar id. */
function decodedEventId(eid: string | undefined): string {
  return (eid && decodeEid(eid)?.eventId) || 'unresolved';
}

/**
 * Deletes partition directories no configured account uses.
 *
 * An account id is a uuid, so a removed account's partition is orphaned: nothing ever
 * signs in to it again, and its cookies are a Google session left on disk for the life of
 * the install. `removeAccount` clears the one it just removed; this catches a crash
 * between the two, and runs before any account-named session is created so nothing holds
 * the files open. Only `magical_account_*` directories are considered.
 */
function pruneOrphanPartitions(partitions: readonly string[]): void {
  const keep = new Set(partitions.map((p) => p.replace(/^persist:/, '')));
  const root = path.join(app.getPath('userData'), 'Partitions');
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return; // No Partitions directory yet: a fresh install.
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('magical_account_')) continue;
    if (keep.has(entry.name)) continue;
    try {
      fs.rmSync(path.join(root, entry.name), { recursive: true, force: true });
      log.info(`Pruned the partition of a removed account: ${entry.name}`);
    } catch (err) {
      log.warn(`Could not prune the partition ${entry.name}:`, err);
    }
  }
}

/**
 * Magical's accounts and the web view each one owns.
 *
 * Lazily instantiates WebContentsViews on demand and suspends inactive ones
 * to keep memory footprint minimal, matching Magimail's architecture.
 */
export class AccountsManager {
  /** The accounts the manager owns, seeded from the constructor argument. */
  private accounts: CalendarAccount[];
  private activeAccountId: AccountId | undefined;
  private readonly pool: RendererPool<CalendarAccount, WebContentsView>;
  /** The shared chrome around each account view. */
  private readonly chrome: AccountChrome<CalendarAccount>;
  /** The key from the last `insertCSS` per view, so re-injecting replaces
   *  rather than stacks. */
  private injectedCss = new WeakMap<WebContentsView, string>();
  /** Serialisation queues for background actions per account, avoiding overlapping DOM mutations. */
  private actionQueues = new Map<string, Promise<unknown>>();
  /** Latest pending date-lock route per account, so rapid moves coalesce to the newest. */
  private pendingDateLockPaths = new Map<AccountId, string>();
  /** Accounts whose date-lock worker is already draining their pending route. */
  private dateLockWorkers = new Set<AccountId>();
  /**
   * Serialises the panel actions that put an account on screen: one window shows one
   * account, so concurrent actions would switch it out from under each other.
   */
  private onScreenActionQueue: Promise<unknown> = Promise.resolve();
  /**
   * The disposer for each account's calendar-id observer.
   *
   * The listener sits on the partition's session, which outlives the account: without
   * holding the disposer, a removed account keeps a listener that mutates its dead record
   * and writes `accounts.json` on every request its partition ever sees again.
   */
  private calendarObservers = new Map<string, () => void>();
  /**
   * Which mode each account's view is in, kept per account so switching away and back
   * returns to the same one. Derived from the route, so a suspension and resume rebuilds
   * it from the URL the view comes back on rather than needing its own persistence.
   */
  private viewModes = new Map<string, ViewMode>();
  private lastChipTimeframes = new Map<string, string>();
  /**
   * The active account's last reported timeframe and date, for accounts that load later.
   * The account id keeps a switch to an unloaded account from reusing the previous
   * account's date before the new one has reported.
   */
  private activeViewRoute: { accountId: AccountId; timeframe: string; dateStr: string } | undefined;
  /** Each account's Start of the week as Apple's weekday number, once it has reported one. */
  private firstWeekdays = new Map<AccountId, number>();
  /**
   * Whether moving the active account moves every other loaded account to the same
   * timeframe and date. Ephemeral: toggled from the toolbar and off on every launch.
   */
  private keepAccountsOnSameDate = false;
  /**
   * The event each account's view is showing, as the page named it.
   *
   * Two sources, kept apart because they answer different questions. A detail panel names
   * its event on the page, and the editor names one in the route; the editor has no panel,
   * so the page reporting none must not clear the event the route named.
   */
  private panelEids = new Map<string, string>();
  private editorEids = new Map<string, string>();
  /** Accounts whose sidebar read is already waiting for a paint, so a reload cannot stack them. */
  private metadataSyncsInFlight = new Set<string>();

  /** Fired whenever the list, its order or an account's fields change, so the
   *  menu and the settings window can be rebuilt from one place. */
  public onAccountsChanged?: () => void;
  public onAccountSwitched?: (accountId: AccountId) => void;
  /**
   * Fired as an account is removed, before its record is dropped.
   *
   * Before, because the caches that have to be purged are keyed by the id: the calendar
   * service sweeps what is no longer configured, and a purge asked for afterwards has
   * nothing left to tell it which account went.
   */
  public onAccountRemoving?: (accountId: AccountId) => void;
  /**
   * Fired when the account on screen crosses between Calendar and Tasks, so a native
   * surface can reconfigure itself without polling the view. Never fired for a background
   * account: the mode that matters is the one in the window.
   */
  public onModeChanged?: (mode: ViewMode) => void;
  /** Fired when the active account's history moves, so the menu can follow it. */
  public onHistoryChanged?: () => void;
  /**
   * Fired when the active account's timeframe or anchor date moves, so the companion sidebar
   * can follow it. `firstWeekday` is Google's own Start of the week, read from the grid that
   * is on screen, and is absent in views whose grid cannot say which day a week starts on.
   */
  public onTimeframeChanged?: (timeframe: string, dateStr?: string, firstWeekday?: number) => void;
  /** Fired when the account on screen draws a different span of calendar dates. */
  public onVisibleRangeChanged?: (
    rangeStart: string,
    rangeEnd: string,
    timeframe: string | undefined,
    isActiveAccount: boolean,
  ) => void;
  /** Fired when the active account's 24-hour time grid scrolls, so the companion sidebar can follow in lockstep. */
  public onGridScroll?: (
    hour: number,
    hourHeight: number,
    gridTop: number,
    gridHeight: number,
    cardTop: number,
  ) => void;
  /** Fired when an account's web view posts a successful calendar or tasks sync mutation. */
  public onSyncMutation?: (accountId: AccountId) => void;
  /**
   * Fired when the event on screen changes, and with nothing when it goes away.
   *
   * The id is the one the page drew, which is what a link has to be built from. The
   * surface reading this has to resolve it, because the panel's id names the occurrence
   * and the cached event it belongs to carries the series' own.
   */
  public onEventSelectionChanged?: (eid: string | undefined, accountId: AccountId) => void;
  /**
   * The events an account has cached, for resolving a panel's id to its occurrence.
   *
   * Injected because the cache belongs to `CalendarService`, which owns the pollers.
   */
  public eventsForAccount?: (accountId: AccountId) => NormalizedCalendarEvent[];

  /** RSVP, delete and task completion: the sync API first, the page as fallback. */
  private readonly actions: CalendarActionDriver;

  /** The page itself, for the work the sync API does not do. */
  private readonly dom: DomCalendarActionDriver;

  constructor(
    private mainWindow: BaseWindow,
    private preloadPath: string,
    /** The accounts to start from, injected so the manager never reads the accounts file itself. */
    accounts: CalendarAccount[],
    private readonly options: {
      initialAccountId?: AccountId;
      /** Hides the window with a reason the visibility log can name. */
      hideWindow?: (reason: string) => void;
    } = {},
  ) {
    this.accounts = accounts;

    this.pool = new RendererPool<CalendarAccount, WebContentsView>(
      {
        window: () => this.mainWindow,
        accountFor: (accountId) => this.accounts.find((a) => a.id === accountId),
        activeAccountId: () => this.activeAccountId,
        createView: (account) => this.createAccountView(account),
        attach: (accountId, view) => {
          if (typeof view.setVisible === 'function') {
            view.setVisible(true);
          }
          if (!this.mainWindow.contentView.children.includes(view)) {
            this.mainWindow.contentView.addChildView(view);
            log.info(`Attached view for account ${accountId} (${this.pool.attachedSummary()})`);
          }
        },
        detach: (accountId, view) => {
          // Suspending every view on window close runs after the window is gone, and
          // its contentView throws once destroyed. The view is still closed either way;
          // there is simply nothing left to take it off.
          if (this.chrome.windowIsGone()) return;
          if (this.mainWindow.contentView.children.includes(view)) {
            this.mainWindow.contentView.removeChildView(view);
            log.info(`Detached view for account ${accountId} (${this.pool.attachedSummary()})`);
          }
        },
        // Magical holds nothing per view: the injected-CSS keys are a WeakMap keyed by the
        // view itself, so they go with it.
        onRelease: () => {},
        rememberUrl: (url) => {
          if (url.startsWith(CALENDAR_BASE_URL)) {
            // The offline cache matches the exact URL, so the query is dropped: the path,
            // which is where the date and the view mode live, stays.
            return withoutQuery(url);
          }
          if (url.startsWith('https://accounts.google.com')) {
            // The query is the whole request here: which service, and where to continue to.
            return url;
          }
          return undefined;
        },
      },
      {
        suspendDelayMinutes: loadSettings().inactiveAccountSuspendMinutes ?? 5,
        log,
      },
    );

    this.chrome = new AccountChrome<CalendarAccount>({
      window: () => this.mainWindow,
      accounts: { list: () => this.accounts, save: (list) => saveAccounts(list) },
      settings: chromeSettings,
      activeAccountId: () => this.activeAccountId,
      viewFor: (accountId) => this.pool.view(accountId),
      appName: 'Magical',
      serviceName: 'Google Calendar',
      isDark: () => nativeTheme.shouldUseDarkColors,
      translate: uiString,
      signedInUrlPrefix: 'https://calendar.google.com/',
      injectSubframeCss: (frame) => this.injectSubframeCss(frame),
      onEmailCaptured: () => this.onAccountsChanged?.(),
      log,
    });

    // Chosen before the first `switchAccount`, because that call is what builds and
    // loads an account's view.
    const initial = this.chrome.resolveInitialAccountId(options.initialAccountId);
    this.activeAccountId = initial.id;

    const stack = createCalendarActionDriver(
      {
        hasAccount: (accountId) => this.accounts.some((a) => a.id === accountId),
        activeAccountId: () => this.activeAccountId,
        viewMode: (accountId) => this.getViewMode(accountId),
        viewFor: (accountId) => this.pool.view(accountId),
        withActionLock: (accountId, label, run) =>
          this.withAccountActionLock(accountId, label, run),
        withAccountOnScreen: (accountId) => this.withAccountOnScreen(accountId),
        wake: (accountId, waitForLoad, destinationDate) =>
          this.wakeAccountForAction(accountId, waitForLoad, destinationDate),
        waitForPage: (view, timeoutMs) => this.waitForPage(view, timeoutMs),
        openEditorWindow: (accountId, eid) => this.editEventInWindow(accountId, eid),
      },
      {
        getAccountContext: (accountId) => {
          const account = this.accounts.find((a) => a.id === accountId);
          if (!account) return undefined;
          const index = this.accounts.indexOf(account);
          return {
            id: account.id,
            partition: account.partition,
            accountIndex: index >= 0 ? index : 0,
            calendarIds: account.calendarIds,
            gaiaId: account.gaiaId,
            apiKey: account.apiKey,
            email: account.email,
          };
        },
      },
    );
    this.actions = stack.actions;
    this.dom = stack.dom;

    // Every partition is configured up front rather than on first view: the
    // clean User-Agent and header sanitisation have to be installed before any
    // request reaches Google, and a background account's first request can be
    // its sign-in.
    log.info(
      `Initialized AccountsManager with ${this.accounts.length} account(s), active=${this.activeAccountId} ` +
        `(requested=${options.initialAccountId ?? 'none'}, source=${initial.source})`,
    );
    pruneOrphanPartitions(this.accounts.map((a) => a.partition));
    for (const account of this.accounts) {
      configureGoogleSession(session.fromPartition(account.partition));
      this.observeCalendars(account);
    }
    this.receiveCalendarLists();
    this.receivePopoutRequests();

    this.mainWindow.on('resize', () => this.updateLayout());
    this.mainWindow.on('hide', () => this.handleWindowHidden());
    this.mainWindow.on('show', () => {
      this.pool.handleWindowShown();
      queueMicrotask(() => {
        const accountId = this.activeAccountId;
        if (!this.pool.isWindowVisible() || !accountId) return;
        if (this.isAccountLoaded(accountId)) return;
        this.switchAccount(accountId);
      });
    });
    if (this.activeAccountId) this.switchAccount(this.activeAccountId);
  }

  // MARK: - Reading

  /** Resolves the account that owns a given webContents id, if any. */
  public getAccountIdForWebContentsId(webContentsId: number): AccountId | undefined {
    for (const [accountId, view] of this.pool.entries()) {
      if (viewIsAlive(view) && view.webContents.id === webContentsId) {
        return accountId;
      }
    }
    return undefined;
  }

  public getAccounts(): CalendarAccount[] {
    return [...this.accounts];
  }

  public getActiveAccountId(): AccountId | undefined {
    return this.activeAccountId;
  }

  public getActiveAccount(): CalendarAccount | undefined {
    return this.accounts.find((a) => a.id === this.activeAccountId);
  }

  public getActiveView(): WebContentsView | undefined {
    const accountId = this.activeAccountId;
    return accountId ? this.pool.view(accountId) : undefined;
  }

  public goBack(): boolean {
    const view = this.getActiveView();
    if (viewIsAlive(view) && view.webContents.navigationHistory.canGoBack()) {
      view.webContents.navigationHistory.goBack();
      return true;
    }
    return false;
  }

  public goForward(): boolean {
    const view = this.getActiveView();
    if (viewIsAlive(view) && view.webContents.navigationHistory.canGoForward()) {
      view.webContents.navigationHistory.goForward();
      return true;
    }
    return false;
  }

  public canGoBack(): boolean {
    const view = this.getActiveView();
    return Boolean(viewIsAlive(view) && view.webContents.navigationHistory.canGoBack());
  }

  public canGoForward(): boolean {
    const view = this.getActiveView();
    return Boolean(viewIsAlive(view) && view.webContents.navigationHistory.canGoForward());
  }

  /**
   * The mode an account's view is in.
   *
   * Defaults to `calendar`: an account that has never navigated is on its way to the
   * grid, and answering `calendar` for it is what leaves an action that needs the grid
   * to run rather than route a view that is nowhere yet.
   */
  public getViewMode(accountId: AccountId): ViewMode {
    return this.viewModes.get(accountId) ?? 'calendar';
  }

  /** The mode of the account on screen, which is the one a native surface follows. */
  public getActiveViewMode(): ViewMode {
    const accountId = this.activeAccountId;
    return accountId ? this.getViewMode(accountId) : 'calendar';
  }

  /**
   * Drives one of Calendar's own toolbar controls.
   *
   * The page scripting lives in the driver; this wakes the account and hands over.
   */
  public async triggerCalendarAction(
    action: 'createEvent' | 'createTask' | 'navPrev' | 'navToday' | 'navNext' | 'search',
    targetAccountId?: AccountId,
  ): Promise<boolean> {
    return this.dom.triggerCalendarAction(action, targetAccountId);
  }

  public async triggerNewTask(targetAccountId?: AccountId): Promise<boolean> {
    return this.dom.triggerNewTask(targetAccountId);
  }

  // MARK: - Views

  private createAccountView(account: CalendarAccount): WebContentsView {
    configureGoogleSession(session.fromPartition(account.partition));

    const view = new WebContentsView({
      webPreferences: {
        // Without this preload the headers name branded Chrome while the page's
        // `navigator.userAgentData` still says Chromium, and Google blocks the
        // sign-in over the disagreement. `sandbox: false` matches Magimail's
        // account views, where the same preload is known to run.
        preload: this.preloadPath,
        partition: account.partition,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        spellcheck: true,
        // `backgroundThrottling` stays at its default. Disabling it stops
        // Electron's hidden-view patch from reaching `DelegatedFrameHost::WasShown`,
        // so a view shown after a spell with nothing attached can produce no frame.
      },
    });
    view.setBackgroundColor('#00000000');

    // At navigation commit, not `dom-ready`: the page is styled before its
    // first paint, so there is no flash of Google's own chrome.
    view.webContents.on('did-navigate', (_event, url) => {
      // The offline page is a `data:` URL carrying the whole document, so logging it
      // whole puts four kilobytes of escaped HTML in the log on every failed load.
      log.info(
        `Account ${account.id} navigated to:`,
        url.startsWith('data:') ? 'the offline page' : redactUrl(url),
      );
      this.injectCss(view);
      this.chrome.clearFailedUrl(account.id, url);
      // The offline page has no calendar route to read the view mode from.
      if (!url.startsWith('data:')) {
        this.updateViewMode(account.id, url);
      }
      if (account.id === this.activeAccountId) this.onHistoryChanged?.();
    });

    // Calendar is a single-page app, so moving between the grid and full-screen Tasks, or
    // between dates and views, changes the path without loading a document. `did-navigate`
    // covers a real load; this covers the in-page transition, which is the commoner one.
    view.webContents.on('did-navigate-in-page', (_event, url) => {
      // The panel is the page's to report, through its own channel; this reads the event a
      // route names. Calendar fires an in-page navigation when a panel *opens*, so anything
      // that cleared the panel here would clear one already on screen.
      this.updateViewMode(account.id, url);
      if (account.id === this.activeAccountId) {
        this.onHistoryChanged?.();
        // Sync straight from the in-page URL rather than waiting for the preload's
        // debounced report; the background account then starts its route sooner.
        if (this.keepAccountsOnSameDate) {
          const route = parseCalendarRoute(url);
          if (route?.dateStr) {
            this.activeViewRoute = {
              accountId: account.id,
              timeframe: route.timeframe,
              dateStr: route.dateStr,
            };
            this.syncAccountsToActiveRoute(account.id, route.timeframe, route.dateStr);
          }
        }
      }
    });

    // The calendar settles here after sign-in, which is when its account chip exists.
    view.webContents.on('did-stop-loading', () => {
      this.chrome.captureAccountEmail(account.id, view.webContents);
    });

    // Chromium's own error page names a net:: code, offers a reload that fails the same
    // way, and never mentions Magical. Replace it with a page that says what cannot be
    // reached and retries the URL that actually failed.
    view.webContents.on(
      'did-fail-load',
      (_event, errorCode, _errorDescription, validatedURL, isMainFrame) => {
        if (!isMainFrame || !isNetworkLoadFailure(errorCode)) return;
        log.warn(`Account ${account.id} could not load ${redactUrl(validatedURL)}: ${errorCode}`);
        this.chrome.handleLoadFailure(account.id, view, validatedURL);
      },
    );

    // An event description's Drive attachments, Maps pins, meeting links and
    // task links go through openExternalUrl to launch native clients when
    // available, falling back to the default browser. Without this they replace
    // the calendar in a window with no way back.
    view.webContents.setWindowOpenHandler(({ url }) => {
      if (isInternalUrl(url)) return { action: 'allow' };
      log.info('Opening external URL from window.open:', redactUrl(url));
      void openExternalUrl(url, account);
      return { action: 'deny' };
    });
    view.webContents.on('will-navigate', (event, url) => {
      if (isInternalUrl(url)) return;
      event.preventDefault();
      log.info('Redirecting navigation to external browser:', redactUrl(url));
      void openExternalUrl(url, account);
    });

    // A companion app is a cross-origin document the top-frame stylesheet cannot
    // reach. At navigation commit rather than finish load, so an opening panel is
    // styled before its first paint instead of flashing light and then dark.
    const injectFrame = (frameProcessId: number, frameRoutingId: number): void => {
      const frame = webFrameMain.fromId(frameProcessId, frameRoutingId);
      if (frame) void this.injectSubframeCss(frame);
    };
    view.webContents.on(
      'did-frame-navigate',
      (_event, _url, _httpResponseCode, _httpStatusText, isMainFrame, processId, routingId) => {
        if (!isMainFrame) injectFrame(processId, routingId);
      },
    );
    view.webContents.on(
      'did-frame-finish-load',
      (_event, isMainFrame, frameProcessId, frameRoutingId) => {
        if (!isMainFrame) injectFrame(frameProcessId, frameRoutingId);
      },
    );

    view.webContents.on('did-finish-load', () => {
      // Only a Calendar page has the sidebar this reads. An offline page or a failed
      // navigation drew none of it, and there is nothing there to wait for.
      if (!view.webContents.getURL().startsWith(`${CALENDAR_BASE_URL}/calendar/`)) return;
      void this.syncCalendarMetadataAfterPaint(account.id);
    });

    return view;
  }

  /** Reloads the active account's failed URL when the network returns. */
  public handleNetworkStatusChange(isOnline: boolean): void {
    this.chrome.handleNetworkStatusChange(isOnline);
  }

  /** The window's `hide`, and a window built hidden, which fires no event. */
  public handleWindowHidden(): void {
    this.pool.handleWindowHidden();
  }

  /** Apply a new inactivity threshold from Settings. */
  public setSuspendDelayMinutes(minutes: number): void {
    this.pool.setSuspendDelayMinutes(minutes);
  }

  /** Tear down every account view that isn't needed right now. Used on quit. */
  /**
   * Writes each account's session storage to disk before the process goes.
   *
   * Driven by the account list: the partitions are `persist:<app>_<id>`, so any
   * fixed pair of names would flush partitions that do not exist and miss the
   * ones that do.
   */
  public flushAccountSessions(): void {
    for (const account of this.accounts) {
      try {
        session.fromPartition(account.partition).flushStorageData();
      } catch {
        // Teardown: a partition that has already gone is not worth failing the quit.
      }
    }
  }

  public suspendAllAccounts(): void {
    this.cancelContentAnimation();
    if (this.windowAnimationTimer) {
      clearTimeout(this.windowAnimationTimer);
      this.windowAnimationTimer = null;
      this.windowAnimationTarget = null;
    }
    this.pool.suspendAllAccounts();
  }

  /** Whether an account currently has a live renderer. */
  public isAccountLoaded(accountId: AccountId): boolean {
    return this.pool.isAccountLoaded(accountId);
  }

  /** Whether loaded accounts follow the active account's date and timeframe. */
  public isKeepingAccountsOnSameDate(): boolean {
    return this.keepAccountsOnSameDate;
  }

  /**
   * Turns the account date lock on or off for this run.
   *
   * Turning it on moves the other loaded accounts straight to the active account's last
   * reported route, since the user expects the lock to take effect where they are now.
   */
  public setKeepAccountsOnSameDate(enabled: boolean): void {
    if (this.keepAccountsOnSameDate === enabled) return;
    this.keepAccountsOnSameDate = enabled;
    log.info(`Account date lock ${enabled ? 'on' : 'off'}`);
    if (!enabled || !this.activeAccountId) return;
    const route = this.currentActiveRoute();
    if (route) {
      this.syncAccountsToActiveRoute(this.activeAccountId, route.timeframe, route.dateStr);
    }
  }

  /** The active view's route, preferring the URL on screen over the last report. */
  private currentActiveRoute(): { timeframe: string; dateStr: string } | undefined {
    const activeId = this.activeAccountId;
    const view = activeId ? this.pool.view(activeId) : undefined;
    if (viewIsAlive(view)) {
      const route = parseCalendarRoute(view.webContents.getURL());
      if (route?.dateStr) return { timeframe: route.timeframe, dateStr: route.dateStr };
    }
    const reported = this.activeViewRoute;
    if (reported && reported.accountId === activeId) {
      return { timeframe: reported.timeframe, dateStr: reported.dateStr };
    }
    return undefined;
  }

  /** Flips the date lock and returns its new state for the toolbar button. */
  public toggleKeepAccountsOnSameDate(): boolean {
    this.setKeepAccountsOnSameDate(!this.keepAccountsOnSameDate);
    return this.keepAccountsOnSameDate;
  }

  /**
   * Loaded accounts whose week starts on a different day from the active account's.
   *
   * Weekly views cannot show the same seven dates when their Start of the week settings
   * differ, so the toolbar warns when switching the lock on in that case.
   */
  public dateLockWeekdayMismatch():
    | {
        activeAccountName: string;
        activeFirstWeekday: number;
        others: { accountName: string; firstWeekday: number }[];
      }
    | undefined {
    const activeId = this.activeAccountId;
    if (!activeId) return undefined;
    const stored = loadSettings().firstWeekdayByAccount ?? {};
    const activeFirstWeekday = this.firstWeekdays.get(activeId) ?? stored[activeId];
    if (activeFirstWeekday === undefined) return undefined;
    const others: { accountName: string; firstWeekday: number }[] = [];
    for (const [accountId] of this.pool.entries()) {
      if (accountId === activeId || !this.pool.isAccountLoaded(accountId)) continue;
      const firstWeekday = this.firstWeekdays.get(accountId) ?? stored[accountId];
      if (firstWeekday === undefined || firstWeekday === activeFirstWeekday) continue;
      const account = this.accounts.find((a) => a.id === accountId);
      others.push({ accountName: account?.name ?? accountId, firstWeekday });
    }
    if (others.length === 0) return undefined;
    const active = this.accounts.find((a) => a.id === activeId);
    return {
      activeAccountName: active?.name ?? activeId,
      activeFirstWeekday,
      others,
    };
  }

  /**
   * Injects the companion stylesheet into one child frame. Any http(s) frame is
   * fair game, so a new Google app or a third-party add-on is covered without a
   * list to keep current. Tasks and a frame that declares a dark colour scheme
   * paint themselves and are left alone. An empty sheet is written rather than
   * skipped, so switching back to light clears an open panel's dark rules.
   */
  private async injectSubframeCss(frame: WebFrameMain): Promise<void> {
    if (frame.isDestroyed() || !isCalendarSubframeUrl(frame.url)) return;

    const css = getCalendarSubframeCss({
      url: frame.url,
      transparent: loadSettings().transparentBackground,
    });
    const code = `(()=>{try{let s=document.getElementById('magical-subframe-styles');if(!s){s=document.createElement('style');s.id='magical-subframe-styles';(document.head||document.documentElement).appendChild(s);}s.textContent=${JSON.stringify(css)};}catch(e){}})()`;
    try {
      await frame.executeJavaScript(code);
    } catch {
      // The frame can navigate away between the event and this call.
    }
  }

  private injectCss(view: WebContentsView): void {
    if (!viewIsAlive(view)) return;

    const settings = loadSettings();
    const css = getCalendarCss({
      transparent: settings.transparentBackground,
      hideSidebar: settings.hideSidebar,
      hideTasksTab: settings.hideTasksTab,
      dark: nativeTheme.shouldUseDarkColors,
    });

    // Removed before the new sheet goes in, so toggling a setting replaces the
    // CSS rather than stacking a second copy whose !important rules would win.
    const previous = this.injectedCss.get(view);
    if (previous) {
      view.webContents.removeInsertedCSS(previous).catch(() => {});
    }
    view.webContents
      .insertCSS(css, { cssOrigin: 'user' })
      .then((key) => {
        this.injectedCss.set(view, key);
        // A companion panel is a separate document; re-apply its sheet too, so
        // a theme or transparency change reaches it without a reload.
        this.chrome.injectAllSubframes(view);
      })
      // Google Calendar then renders on its own canvas under vibrancy, which
      // the user reports as washed-out or unreadable rather than as a failure.
      .catch((err) => log.error('Could not inject the calendar CSS:', err));
  }

  /** Re-applies the canvas CSS everywhere. Called when a setting changes. */
  public reinjectCss(): void {
    for (const [, view] of this.pool.entries()) {
      this.injectCss(view);
    }
  }

  /**
   * Leaves the full-screen Tasks route for the calendar, if the active account is on it.
   *
   * Called when "Hide Tasks tab" is switched on: the switcher that would take the user
   * back is now hidden, so leaving them on the Tasks page strands them. The route is the
   * driver's.
   */
  public leaveTasksRouteIfActive(): void {
    const accountId = this.activeAccountId;
    const view = accountId ? this.pool.view(accountId) : undefined;
    if (!viewIsAlive(view)) return;

    void this.dom
      .leaveTasksRouteIfActive(view)
      .catch((err) => log.error('Could not leave the Tasks route:', err));
  }

  private windowAnimationTarget: { targetWidth: number; sidebarVisible: boolean } | null = null;
  private windowAnimationTimer: NodeJS.Timeout | null = null;
  private contentAnimationTimer: NodeJS.Timeout | null = null;

  private cancelContentAnimation(): void {
    if (this.contentAnimationTimer) {
      clearInterval(this.contentAnimationTimer);
      this.contentAnimationTimer = null;
    }
  }

  /**
   * Freezes Calendar bounds during Cocoa window expand/shrink animations so the
   * WebContentsView stays rock-solid instead of thrashing through intermediate widths.
   */
  public beginWindowAnimation(targetWidth: number, sidebarVisible: boolean): void {
    this.cancelContentAnimation();
    this.windowAnimationTarget = { targetWidth, sidebarVisible };

    if (this.windowAnimationTimer) {
      clearTimeout(this.windowAnimationTimer);
    }

    if (!sidebarVisible) {
      const [, height] = this.mainWindow.getContentSize();
      const bounds = layoutCalendarView(targetWidth, height, { sidebarVisible: false });
      for (const [, view] of this.pool.entries()) {
        view.setBounds(bounds);
      }
    }

    this.windowAnimationTimer = setTimeout(() => {
      this.windowAnimationTarget = null;
      this.windowAnimationTimer = null;
      this.updateLayout();
    }, 280);
  }

  /**
   * Resizes Calendar views smoothly across an in-place sidebar transition.
   *
   * When the window is already wide or fullscreen, the Cocoa window frame does
   * not expand or shrink. Instead, the native sidebar slides in or out over 250 ms.
   * Interpolating the WebContentsView width over the same duration with the same
   * cubic curve keeps Google Calendar resizing in lockstep with the sidebar.
   */
  public animateContentResize(sidebarVisible: boolean, durationMs: number = 250): void {
    if (this.chrome.windowIsGone()) return;

    this.cancelContentAnimation();
    if (this.windowAnimationTimer) {
      clearTimeout(this.windowAnimationTimer);
      this.windowAnimationTimer = null;
      this.windowAnimationTarget = null;
    }

    const [contentWidth, contentHeight] = this.mainWindow.getContentSize();
    const availHeight = Math.max(0, contentHeight - TITLEBAR_HEIGHT);
    const collapsedWidth = Math.max(0, contentWidth - SIDEBAR_WIDTH);
    const expandedWidth = contentWidth;

    const startWidth = sidebarVisible ? expandedWidth : collapsedWidth;
    const endWidth = sidebarVisible ? collapsedWidth : expandedWidth;

    const startTime = Date.now();
    const duration = Math.max(1, durationMs);
    const frameIntervalMs = 16;

    this.contentAnimationTimer = setInterval(() => {
      if (this.chrome.windowIsGone()) {
        this.cancelContentAnimation();
        return;
      }

      const elapsed = Date.now() - startTime;
      const t = Math.min(1, Math.max(0, elapsed / duration));
      const progress = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
      const currentWidth = Math.round(startWidth + (endWidth - startWidth) * progress);

      const bounds = {
        x: 0,
        y: TITLEBAR_HEIGHT,
        width: currentWidth,
        height: availHeight,
      };

      for (const [, view] of this.pool.entries()) {
        if (viewIsAlive(view)) {
          view.setBounds(bounds);
        }
      }

      if (t >= 1) {
        this.cancelContentAnimation();
        this.updateLayout();
      }
    }, frameIntervalMs);
  }

  public updateLayout(): void {
    if (this.chrome.windowIsGone()) return;
    if (this.windowAnimationTarget) return;

    this.cancelContentAnimation();

    const [width, height] = this.mainWindow.getContentSize();
    const settings = loadSettings();
    const bounds = layoutCalendarView(width, height, {
      sidebarVisible: settings.sidebarVisible,
    });
    for (const [, view] of this.pool.entries()) {
      view.setBounds(bounds);
    }
  }

  /**
   * Serialises background actions on an account's view.
   *
   * Multiple actions on the same account (for instance, responding to two rapid alerts or
   * deleting during an RSVP retry) must not fight over view attachment, history routing,
   * or previous-path restoration.
   */
  private async withAccountActionLock<T>(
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
  private async withAccountOnScreen(accountId: AccountId): Promise<() => void> {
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

    const previousAccountId = this.activeAccountId;
    const wasActive = accountId === previousAccountId;
    const windowWasVisible = this.pool.isWindowVisible();
    let switched = false;

    try {
      if (!windowWasVisible) this.mainWindow.showInactive();
      // Even the active account's view may have been released while the window was hidden.
      this.switchAccount(accountId);
      switched = this.activeAccountId === accountId;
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
        const userMovedOn = switched && this.activeAccountId !== accountId;
        if (!wasActive && switched && !userMovedOn && previousAccountId) {
          this.switchAccount(previousAccountId);
        }
        if (!windowWasVisible && !userMovedOn && this.pool.isWindowVisible()) {
          if (this.options.hideWindow) this.options.hideWindow('panel-action');
          else this.mainWindow.hide();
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
    if (this.mainWindow.contentView.children.includes(view)) return () => {};

    const [width, height] = this.mainWindow.getContentSize();
    const settings = loadSettings();
    view.setBounds(
      layoutCalendarView(width, height, {
        sidebarVisible: settings.sidebarVisible,
      }),
    );
    if (typeof view.setVisible === 'function') {
      view.setVisible(false);
    }
    this.mainWindow.contentView.addChildView(view, 0);
    log.info(
      `Attached view for background action on account ${accountId} at index 0 (${this.pool.attachedSummary()})`,
    );

    return () => {
      if (!viewIsAlive(view)) return;
      // The user may have switched to this account while the action ran.
      if (accountId === this.activeAccountId) {
        if (typeof view.setVisible === 'function') {
          view.setVisible(true);
        }
        return;
      }
      if (this.mainWindow.contentView.children.includes(view)) {
        this.mainWindow.contentView.removeChildView(view);
        log.info(
          `Detached view for background action on account ${accountId} (${this.pool.attachedSummary()})`,
        );
      }
      if (typeof view.setVisible === 'function') {
        view.setVisible(true);
      }
    };
  }

  // MARK: - Switching

  /** The renderer an action needs, waking a suspended account behind it. */
  private wakeAccountForAction(
    accountId: AccountId,
    waitForLoad = true,
    destinationDate?: Date,
  ): Promise<{ view: WebContentsView; release: () => void } | undefined> {
    return this.pool.wakeForAction(accountId, {
      loginUrl: CALENDAR_LOGIN_URL,
      transformSuspendedUrl: destinationDate
        ? (url) => this.resolveResumeUrl(accountId, url, destinationDate)
        : undefined,
      attachForAction: (view) => this.attachForBackgroundAction(view, accountId),
      waitForLoad: waitForLoad ? (view) => this.waitForPage(view) : undefined,
    });
  }

  private resolveResumeUrl(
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
        this.lastChipTimeframes.get(accountId),
      );
      return `${CALENDAR_BASE_URL}${targetPath}`;
    }

    const route = lockedRoute ?? this.currentActiveRoute();
    if (!this.keepAccountsOnSameDate || !route) return url;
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
   * with an RSVP or delete.
   */
  private navigateAccount(accountId: AccountId, timeframe: string, dateStr: string): void {
    const view = this.pool.view(accountId);
    if (!this.pool.isAccountLoaded(accountId) || !viewIsAlive(view)) {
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

    void this.withAccountActionLock(accountId, 'date-lock', async () => {
      try {
        while (true) {
          const target = this.pendingDateLockPaths.get(accountId);
          if (!target) break;
          this.pendingDateLockPaths.delete(accountId);

          const current = this.pool.view(accountId);
          if (!this.pool.isAccountLoaded(accountId) || !viewIsAlive(current)) {
            log.info(
              `Date lock: ${accountId} unloaded before it could move; it will catch up when shown`,
            );
            break;
          }
          if (pathnameOf(current.webContents.getURL()) === target) {
            log.info(`Date lock: ${accountId} is already on ${target}`);
            continue;
          }
          const moved = await this.dom.navigateIfIdle(current, target);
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

  /** Applies the active account's report to every other loaded account. */
  private syncAccountsToActiveRoute(sourceId: AccountId, timeframe: string, dateStr: string): void {
    let others = 0;
    for (const [accountId] of this.pool.entries()) {
      if (accountId === sourceId) continue;
      others += 1;
      this.navigateAccount(accountId, timeframe, dateStr);
    }
    log.info(
      `Date lock: ${sourceId} reported ${timeframe} ${dateStr}; ${others} other loaded account(s)`,
    );
  }

  /**
   * Waits for the document to finish loading, without assuming which route it is on.
   *
   * `waitForCalendar` asks for a grid, which the search and editor routes do not have;
   * a toolbar action can run on any of them. This is the floor every action needs.
   */
  private async waitForPage(view: WebContentsView, timeoutMs = 15_000): Promise<boolean> {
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

  /**
   * Answers an invitation using CalendarActionDriver (sync API first, DOM fallback).
   */
  public async performRsvp(
    accountId: AccountId,
    eid: string,
    response: RsvpResponse,
    startTime: Date,
    timing?: RsvpTiming,
  ): Promise<RsvpOutcome> {
    const view = this.pool.view(accountId);
    return this.actions.performRsvp(view, accountId, eid, response, startTime, timing);
  }

  /**
   * Navigates the active account view to a specific date.
   */
  public async navigateToDate(date: Date, mode?: string): Promise<boolean> {
    const view = this.getActiveView();
    if (!view || !viewIsAlive(view)) return false;
    return this.dom.navigateToDate(view, date, mode);
  }

  /**
   * Opens one event's editor in a window of its own.
   *
   * For the surfaces that name an event directly, the sidebar, the menu bar and the
   * panel's own edit control, rather than the reveal path a link takes. The account
   * decides the session and the index, as it does for every other request here.
   */
  public editEventInWindow(accountId: AccountId, eid?: string): boolean {
    const account = this.accounts.find((a) => a.id === accountId);
    if (!account) {
      log.warn(`No account ${accountId} to pop an event out of`);
      return false;
    }
    if (!isEditableEid(eid)) {
      // Only the decoded event id is logged: an eid carries the calendar id, which is the
      // account's own address on a primary calendar.
      log.info('Event editor skipped an id Google will not load:', decodedEventId(eid));
      return false;
    }
    const index = this.accounts.indexOf(account);
    openEventEditWindow({
      eid,
      partition: account.partition,
      accountIndex: index >= 0 ? index : 0,
      email: account.email,
      account,
      isAccountCurrent: () => this.accounts.some((a) => a.id === account.id),
    });
    return true;
  }

  /**
   * Opens a new event's editor in a window of its own, optionally prefilled.
   *
   * A prefilled create carries its fields in Google's add-to-calendar URL, so it loads that
   * page rather than the blank editor. No id means no dedupe, as with two blank creates.
   */
  public openNewEventInWindow(accountId: AccountId, templateUrl?: string): boolean {
    const account = this.accounts.find((a) => a.id === accountId);
    if (!account) {
      log.warn(`No account ${accountId} to pop a new event out of`);
      return false;
    }
    const index = this.accounts.indexOf(account);
    openEventEditWindow({
      url: templateUrl,
      partition: account.partition,
      accountIndex: index >= 0 ? index : 0,
      email: account.email,
      account,
      isAccountCurrent: () => this.accounts.some((a) => a.id === account.id),
    });
    return true;
  }

  /**
   * Shows one event in its own account's view, with its detail panel open.
   *
   * What a banner does when the user clicks its body.
   */
  public async revealEvent(accountId: AccountId, eid: string, at: Date): Promise<RevealOutcome> {
    return this.dom.revealEvent(this.pool.view(accountId), accountId, eid, at);
  }

  /**
   * Deletes an event using CalendarActionDriver (sync API first, DOM fallback).
   */
  public async deleteEvent(
    accountId: AccountId,
    eid: string,
    startTime: Date,
    isTask = false,
  ): Promise<'ok' | 'busy' | 'failed'> {
    const view = this.pool.view(accountId);
    return this.actions.deleteEvent(view, accountId, eid, startTime, isTask);
  }

  /**
   * Ticks a task off in Google Tasks, or ticks it back open, using CalendarActionDriver.
   */
  public async setTaskCompleted(
    accountId: AccountId,
    eid: string,
    startTime: Date,
    completed: boolean,
  ): Promise<'ok' | 'busy' | 'failed'> {
    const view = this.pool.view(accountId);
    return this.actions.setTaskCompleted(view, accountId, eid, startTime, completed);
  }

  /**
   * Records an account's mode from a navigation and tells the window when it matters.
   *
   * A missing previous value counts as `calendar`, so the first navigation into Tasks is
   * a transition and fires once; the first into the grid is not, because that is already
   * the default a surface starts on. Only the account on screen is announced: the mode a
   * background account is in changes nothing the user can see.
   */
  private updateViewMode(accountId: AccountId, url: string, rememberActiveRoute = true): void {
    const routeInfo = parseCalendarRoute(url);
    if (routeInfo) {
      if (isChipTimeframe(routeInfo.timeframe)) {
        this.lastChipTimeframes.set(accountId, routeInfo.timeframe);
      }
      if (accountId === this.activeAccountId) {
        if (rememberActiveRoute && routeInfo.dateStr) {
          this.activeViewRoute = {
            accountId,
            timeframe: routeInfo.timeframe,
            dateStr: routeInfo.dateStr,
          };
        }
        this.onTimeframeChanged?.(routeInfo.timeframe, routeInfo.dateStr);
      }
    }
    // The editor names its event in the path, and the page cannot: it draws no panel to
    // read one off. This writes the editor's own store, so the page reporting no panel
    // when the editor replaces one does not clear what the route named.
    this.setEditorEid(accountId, eventIdFromRoute(url));
    const next = viewModeForPath(pathnameOf(url));
    const previous = this.viewModes.get(accountId) ?? 'calendar';
    this.viewModes.set(accountId, next);
    if (previous === next) return;
    log.info(`Account ${accountId} view mode: ${previous} -> ${next}`);
    if (accountId === this.activeAccountId) this.onModeChanged?.(next);
  }

  /** Records the event a detail panel has open. */
  private setPanelEid(accountId: AccountId, eid: string | undefined): void {
    this.setSelectedEid(accountId, eid, this.panelEids);
  }

  /** Records the event a full-screen editor's route names. */
  private setEditorEid(accountId: AccountId, eid: string | undefined): void {
    this.setSelectedEid(accountId, eid, this.editorEids);
  }

  /**
   * Records one source's event for an account, and announces when the account in the
   * window ends up showing a different event.
   *
   * The comparison is on what the account is showing rather than on the one store, because
   * a panel closing while the editor is open changes that store and not the view.
   */
  private setSelectedEid(
    accountId: AccountId,
    eid: string | undefined,
    store: Map<string, string>,
  ): void {
    const previous = this.eventFor(accountId);
    if (eid) store.set(accountId, eid);
    else store.delete(accountId);
    if (accountId !== this.activeAccountId) return;
    const next = this.eventFor(accountId);
    if (previous === next) return;
    this.onEventSelectionChanged?.(next, accountId);
  }

  /** The editor's event for an account, falling back to a panel's. */
  private eventFor(accountId: AccountId): string | undefined {
    return this.editorEids.get(accountId) ?? this.panelEids.get(accountId);
  }

  /**
   * The id of the entry in view, or undefined.
   *
   * The editor wins over a panel, because a view cannot be showing both: opening the editor from
   * a panel covers it, and the panel's report would otherwise outlive it.
   *
   * Nothing is filtered by kind, because Google's event route opens a task and a working location
   * as it opens an appointment. The Tasks tab is the one place with nothing to share: it draws
   * task rows rather than the calendar grid, and a link from there would name an event the user
   * cannot see.
   */
  public getSelectedEventId(): string | undefined {
    const accountId = this.activeAccountId;
    if (!accountId) return undefined;
    if (this.getViewMode(accountId) === 'tasks') return undefined;
    return this.eventFor(accountId);
  }

  /**
   * The link a share should offer for the event on screen, or undefined when there is none.
   *
   * Resolved through the cached events rather than used as the page drew it, because a
   * panel's id names an occurrence whose event inherited the series instance's own. See
   * `shareableEid` for what that changes.
   */
  public getSelectedEventLink(): string | undefined {
    const eid = this.selectedEventEid();
    return eid ? shareableEventLink(eid) : undefined;
  }

  /**
   * The same event as an https address, for a recipient who has neither app.
   *
   * The second of the two forms a share offers, and never the one the picker is handed: a
   * link that opens natively on the recipient's phone is the better default. See
   * `shareableEventLink` for why there are two.
   */
  public getSelectedEventWebLink(): string | undefined {
    const eid = this.selectedEventEid();
    return eid ? shareableWebEventLink(eid) : undefined;
  }

  /**
   * The same event on `magical://`, which is the local and automation form.
   *
   * Not a share: this one is for the person at this Mac, pasting it into a Shortcut, Raycast
   * or a terminal. Nothing on screen shows a `magical://` link, so without this item there
   * is no way to obtain one, and the `eid` these links are built from is not visible
   * anywhere either.
   *
   * Built by `buildEventLink` rather than assembled here, so the reveal a banner sends and
   * the link this menu hands out are the same string. That carries the account id and the
   * occurrence's `at`, because an `eid` names an event but not where it sits and a reveal
   * routes to its day before its chip exists.
   *
   * An event outside the polled window has no start time, and a link without `at` is one this
   * app refuses: `openDeepLink` cannot route to an event it cannot place, so copying one would
   * hand out a link that fails on arrival. The item dims instead, which is why it reads
   * `getSelectedEventAppLink` rather than the shared `isEventSelected` the other three use.
   */
  public getSelectedEventAppLink(): string | undefined {
    const event = this.selectedEvent();
    if (!event || !this.activeAccountId) return undefined;
    return buildEventLink(event, this.activeAccountId);
  }

  /**
   * The cached event the panel on screen names.
   *
   * The panel is named by a chip id, and an occurrence this app expanded from a series
   * schedule keeps the series instance's own `eid`, so the cache is what turns the drawn id
   * into the event on screen. Undefined when nothing cached accounts for the id, which is
   * the common case for an event outside the polled window.
   */
  private selectedEvent(): NormalizedCalendarEvent | undefined {
    const eid = this.getSelectedEventId();
    if (!eid) return undefined;
    return this.eventsForActiveAccount().find(
      (event) => eventEid(event) === eid || extractEid(event) === eid,
    );
  }

  /**
   * The `eid` of the event on screen, resolved through the cache.
   *
   * Shared by both link forms so they cannot answer about different occurrences, which is
   * the failure `shareableEid` exists to prevent.
   */
  private selectedEventEid(): string | undefined {
    const eid = this.getSelectedEventId();
    if (!eid) return undefined;
    // No `?? eid`: `shareableEid` answers undefined both for an id nothing cached accounts for
    // (handled before this, by `getSelectedEventId`) and for a cached block that is not an
    // appointment. Falling back would share the block it just refused.
    return shareableEid(eid, this.eventsForActiveAccount());
  }

  /**
   * The events the active account has cached, for resolving a panel's id.
   *
   * Supplied by the poller's owner rather than read here: the cache belongs to
   * `CalendarService`, and this manager has no reference to it.
   */
  private eventsForActiveAccount(): NormalizedCalendarEvent[] {
    const accountId = this.activeAccountId;
    return (accountId ? this.eventsForAccount?.(accountId) : undefined) ?? [];
  }

  /** Puts the event on screen's link on the clipboard. Does nothing when nothing is in view. */
  public copySelectedEventLink(): boolean {
    const link = this.getSelectedEventLink();
    if (!link) return false;
    clipboard.writeText(link);
    log.info('Copied the selected event link');
    return true;
  }

  /** Puts the event on screen's `magical://` link on the clipboard, for a shortcut or a script. */
  public copySelectedEventAppLink(): boolean {
    const link = this.getSelectedEventAppLink();
    if (!link) return false;
    clipboard.writeText(link);
    log.info('Copied the selected event app link');
    return true;
  }

  /** Puts the event on screen's web address on the clipboard, for a recipient without the app. */
  public copySelectedEventWebLink(): boolean {
    const link = this.getSelectedEventWebLink();
    if (!link) return false;
    clipboard.writeText(link);
    log.info('Copied the selected event web link');
    return true;
  }

  /** Opens the macOS share picker on the event on screen's link. */
  public shareSelectedEvent(): boolean {
    const link = this.getSelectedEventLink();
    const view = this.getActiveView();
    if (!link || !viewIsAlive(view)) return false;
    showNativeSharingPicker(this.mainWindow, [link]);
    return true;
  }

  /**
   * Selects an account and points its view at a URL.
   *
   * Two steps that only make sense together, so callers name both once rather than
   * sequencing them: `switchAccount` selects the account and wakes its renderer (loading
   * `resumeUrl`), and the load then replaces that with the destination. A deep link that
   * names an account but skipped the switch would land the URL in whichever account
   * happened to be on screen.
   *
   * A navigation rather than a new window: the event opens where the user already reads
   * their calendar.
   */
  public openInAccount(accountId: AccountId | undefined, url: string): void {
    const targetAccount = findAccountByIdOrEmail(this.accounts, accountId);
    const target = targetAccount ? targetAccount.id : this.activeAccountId;
    if (!target) return;
    this.switchAccount(target);

    const view = this.pool.view(target);
    if (!viewIsAlive(view)) {
      log.warn(`No view for ${target}; navigation to ${redactUrl(url)} dropped`);
      return;
    }
    void Promise.resolve(view.webContents.loadURL(url)).catch((err) => {
      log.warn(`Navigation to ${redactUrl(url)} on ${target} failed:`, err);
    });
  }

  /**
   * Records the account on screen so a plain relaunch returns to it.
   *
   * Called on the way out rather than on every switch, so an ordinary member switch
   * costs no settings write and boot still sees what a normal quit left behind.
   */
  public persistActiveAccount(): void {
    if (!this.activeAccountId) return;
    if (loadSettings().lastActiveAccountId === this.activeAccountId) return;
    saveSetting('lastActiveAccountId', this.activeAccountId);
  }

  public switchAccount(accountId: AccountId, destinationDate?: Date): void {
    const targetAccount = findAccountByIdOrEmail(this.accounts, accountId);
    if (!targetAccount) return;
    const resolvedAccountId = targetAccount.id;

    const existingView = this.pool.view(resolvedAccountId);
    if (
      resolvedAccountId === this.activeAccountId &&
      this.pool.isAccountLoaded(resolvedAccountId) &&
      viewIsAlive(existingView) &&
      this.mainWindow.contentView.children.includes(existingView)
    ) {
      if (typeof existingView.setVisible === 'function') {
        existingView.setVisible(true);
      }
      return;
    }

    const lockedRoute = this.keepAccountsOnSameDate ? this.currentActiveRoute() : undefined;
    log.info(`Switching active account to ${resolvedAccountId}`);
    this.activeAccountId = resolvedAccountId;
    const activeView = this.pool.attachOnly(resolvedAccountId);
    if (!activeView) return;

    this.updateLayout();

    // Load URL only after view is attached and has full window bounds. A
    // resumed account returns to where it was rather than to the default view,
    // or straight to the target day when woken for a reveal link.
    const firstLoad = this.pool.firstLoadUrl(resolvedAccountId, CALENDAR_LOGIN_URL);
    const currentUrl = activeView.webContents.getURL();
    if (currentUrl) {
      this.updateViewMode(resolvedAccountId, currentUrl, !firstLoad);
    }
    if (!firstLoad && currentUrl && !parseCalendarRoute(currentUrl)?.dateStr) {
      this.activeViewRoute = undefined;
    }
    if (firstLoad) {
      activeView.webContents.loadURL(
        this.resolveResumeUrl(resolvedAccountId, firstLoad, destinationDate, lockedRoute),
      );
    } else if (this.keepAccountsOnSameDate) {
      const route = this.currentActiveRoute();
      if (route) {
        this.syncAccountsToActiveRoute(resolvedAccountId, route.timeframe, route.dateStr);
      }
    }

    this.onAccountsChanged?.();
    this.onAccountSwitched?.(resolvedAccountId);
    // The account that just came forward brings its own selection with it, and the one
    // that went away leaves nothing the surface can act on.
    this.onEventSelectionChanged?.(this.getSelectedEventId(), resolvedAccountId);
  }

  public switchToIndex(index: number): void {
    const account = this.accounts[index];
    if (account) this.switchAccount(account.id);
  }

  // MARK: - Editing

  public addAccount(name?: string, color?: string): CalendarAccount {
    const account = createAccount(name?.trim() || 'New Account', this.accounts);
    if (color) account.color = color;

    log.info(`Adding account ${account.id}`);
    this.accounts.push(account);
    saveAccounts(this.accounts);
    configureGoogleSession(session.fromPartition(account.partition));
    this.observeCalendars(account);

    // Switched to immediately: a new account's entire purpose is the sign-in
    // sitting behind it, and leaving it in the background makes adding one look
    // like it did nothing.
    this.switchAccount(account.id);
    this.onAccountsChanged?.();
    return account;
  }

  public removeAccount(accountId: AccountId): boolean {
    // The last account cannot go — there would be nothing to show.
    if (this.accounts.length <= 1) return false;
    const index = this.accounts.findIndex((a) => a.id === accountId);
    if (index === -1) return false;

    log.info(`Removing account ${accountId}`);
    this.onAccountRemoving?.(accountId);
    this.pool.removeView(accountId);
    this.chrome.forgetAccount(accountId);
    this.actionQueues.delete(accountId);
    // A mode belongs to the account record; an entry left behind would be read back if
    // the same id were ever reused.
    this.viewModes.delete(accountId);
    this.panelEids.delete(accountId);
    this.editorEids.delete(accountId);
    this.lastChipTimeframes.delete(accountId);
    this.firstWeekdays.delete(accountId);
    this.pendingDateLockPaths.delete(accountId);
    // The partition and its cookies stay on disk deliberately, but the observer does not:
    // it belongs to a record that no longer exists.
    this.calendarObservers.get(accountId)?.();
    this.calendarObservers.delete(accountId);
    const removedPartition = this.accounts[index].partition;

    this.accounts.splice(index, 1);
    saveAccounts(this.accounts);

    // The account id is a timestamp, so this partition is never signed in to again: its
    // cookies are a Google session left on disk for the life of the install, and a re-add
    // gets a new id and a new partition. Clearing removes the credential now; the
    // directory itself is swept on the next launch. Nothing is recoverable by keeping it.
    const ses = session.fromPartition(removedPartition);
    void ses.clearStorageData().catch((err) => {
      log.warn(`Could not clear the session for the removed account ${accountId}:`, err);
    });
    void ses.clearCache().catch(() => {});

    if (this.activeAccountId === accountId) {
      this.switchAccount(this.accounts[Math.min(index, this.accounts.length - 1)].id);
      if (this.activeAccountId) saveSetting('lastActiveAccountId', this.activeAccountId);
    } else if (loadSettings().lastActiveAccountId === accountId && this.activeAccountId) {
      saveSetting('lastActiveAccountId', this.activeAccountId);
    }
    this.onAccountsChanged?.();
    return true;
  }

  /**
   * Records the calendars an account's view asks Google for.
   *
   * Set up once per partition, alongside the session configuration, because the
   * observation has to be in place before the view's first request — that request is
   * often the only one naming the full set. Merges rather than replaces: a single
   * request may name just one subscribed calendar.
   */
  private observeCalendars(account: CalendarAccount): void {
    this.calendarObservers.get(account.id)?.();

    const stopIds = observeCalendarIds(account.partition, (calendarIds) => {
      const known = account.calendarIds ?? [];
      const merged = [...known];
      for (const id of calendarIds) if (!merged.includes(id)) merged.push(id);
      if (merged.length === known.length) return;

      account.calendarIds = merged;
      saveAccounts(this.accounts);
      this.onCalendarIdsChanged?.(account.id, merged);
    });

    // The same view's `sync.sync` traffic carries the sync state a direct write reuses;
    // see `calendar-sync-state.ts`.
    const stopSyncState = observeSyncState(account.partition, () => {
      this.onSyncMutation?.(account.id);
    });

    this.calendarObservers.set(account.id, () => {
      stopIds();
      stopSyncState();
    });
  }

  /**
   * Takes the calendar list a view reports out of its own sync response.
   *
   * The sender decides which account this is, not the message: a renderer naming its own
   * account could name another's, and the view is already the account.
   *
   * This is better than what the DOM extraction produces and overwrites it. The extraction
   * stays for the window before a view has been served a full sync, which is the only
   * response carrying the list -- later ones are deltas.
   */
  /**
   * Opens an event's editor in a window when a view's panel asks for it.
   *
   * The sender decides which account this is, as with every other channel here: the view
   * is the account, and a renderer naming its own could name somebody else's. The
   * partition comes from the account so the window is already signed in. The index is the
   * account's position in the list, the same convention the pollers use.
   */
  private receivePopoutRequests(): void {
    ipcMain.on(GCAL_EDIT_WINDOW_CHANNEL, (event, payload: { eid?: string }) => {
      const eid = payload?.eid;

      const entry = [...this.pool.entries()].find(
        ([, view]) => viewIsAlive(view) && view.webContents === event.sender,
      );
      if (!entry) return;

      const account = this.accounts.find((a) => a.id === entry[0]);
      if (!account) return;
      if (!isEditableEid(eid)) {
        log.info('Event editor skipped an id Google will not load:', decodedEventId(eid));
        return;
      }

      const index = this.accounts.indexOf(account);
      openEventEditWindow({
        eid,
        partition: account.partition,
        accountIndex: index >= 0 ? index : 0,
        email: account.email,
        account,
      });
    });

    ipcMain.on(GCAL_EVENT_SELECTION_CHANNEL, (event, payload: { eid?: string | null }) => {
      const entry = [...this.pool.entries()].find(
        ([, view]) => viewIsAlive(view) && view.webContents === event.sender,
      );
      if (!entry) return;
      this.setPanelEid(entry[0], payload?.eid ?? undefined);
    });
  }

  private receiveCalendarLists(): void {
    ipcMain.on(
      GCAL_VIEW_MODE_CHANNEL,
      (event, payload: { timeframe?: string; dateStr?: string; firstWeekday?: number }) => {
        const entry = [...this.pool.entries()].find(
          ([, view]) => viewIsAlive(view) && view.webContents === event.sender,
        );
        if (!entry) return;
        const [accountId] = entry;
        if (
          typeof payload?.firstWeekday === 'number' &&
          payload.firstWeekday >= 1 &&
          payload.firstWeekday <= 7
        ) {
          this.firstWeekdays.set(accountId, payload.firstWeekday);
        }
        if (isChipTimeframe(payload?.timeframe)) {
          this.lastChipTimeframes.set(accountId, payload.timeframe);
        }
        // Any account starts a read, because the tray and the sidebar draw across all of them.
        // Only the window's account moves the sidebar's window, or a background account would
        // swap in its own dates.
        const range = payload as { rangeStart?: string; rangeEnd?: string };
        const isActive = accountId === this.activeAccountId;
        if (range?.rangeStart && range?.rangeEnd) {
          this.onVisibleRangeChanged?.(
            range.rangeStart,
            range.rangeEnd,
            payload?.timeframe,
            isActive,
          );
        }
        if (accountId === this.activeAccountId && payload?.timeframe) {
          log.info(
            `Received GCAL_VIEW_MODE_CHANNEL: ${payload.timeframe} (date: ${payload.dateStr}, first weekday: ${payload.firstWeekday})`,
          );
          this.onTimeframeChanged?.(payload.timeframe, payload.dateStr, payload.firstWeekday);
          if (payload.dateStr) {
            this.activeViewRoute = {
              accountId,
              timeframe: payload.timeframe,
              dateStr: payload.dateStr,
            };
            if (this.keepAccountsOnSameDate) {
              this.syncAccountsToActiveRoute(accountId, payload.timeframe, payload.dateStr);
            }
          }
        }
      },
    );

    ipcMain.on(
      GCAL_GRID_SCROLL_CHANNEL,
      (
        event,
        payload: {
          hour?: number;
          hourHeight?: number;
          gridTop?: number;
          gridHeight?: number;
          cardTop?: number;
        },
      ) => {
        const entry = [...this.pool.entries()].find(
          ([, view]) => viewIsAlive(view) && view.webContents === event.sender,
        );
        if (!entry) return;
        const [accountId] = entry;
        if (accountId === this.activeAccountId && typeof payload?.hour === 'number') {
          this.onGridScroll?.(
            payload.hour,
            payload.hourHeight ?? 48,
            payload.gridTop ?? 148,
            payload.gridHeight ?? 600,
            payload.cardTop ?? 64,
          );
        }
      },
    );

    ipcMain.on(
      CALENDAR_LIST_CHANNEL,
      (
        event,
        payload: RawCalendar[] | { calendars?: RawCalendar[]; gaiaId?: string; apiKey?: string },
      ) => {
        const raw = Array.isArray(payload) ? payload : (payload?.calendars ?? []);
        const gaiaId = !Array.isArray(payload) ? payload?.gaiaId : undefined;
        const apiKey = !Array.isArray(payload) ? payload?.apiKey : undefined;

        const entry = [...this.pool.entries()].find(
          ([, view]) => viewIsAlive(view) && view.webContents === event.sender,
        );
        if (!entry) return;
        const [accountId] = entry;
        const account = this.accounts.find((a) => a.id === accountId);
        if (!account) return;

        let changed = false;

        if (gaiaId && account.gaiaId !== gaiaId) {
          account.gaiaId = gaiaId;
          changed = true;
        }

        if (apiKey && account.apiKey !== apiKey) {
          account.apiKey = apiKey;
          changed = true;
        }

        if (Array.isArray(raw) && raw.length > 0) {
          const calendars = mergeCalendarList(
            account.calendars ?? [],
            resolveCalendarList(raw),
            account.color,
          );

          if (JSON.stringify(account.calendars ?? []) !== JSON.stringify(calendars)) {
            account.calendars = calendars;
            const knownIds = new Set(account.calendarIds ?? []);
            for (const cal of calendars) knownIds.add(cal.id);
            account.calendarIds = [...knownIds];
            changed = true;
          }
        }

        if (changed) {
          saveAccounts(this.accounts);
          log.info(`Account ${accountId} updated calendars/identity from its own view`);
          this.onAccountsChanged?.();
        }
      },
    );
  }

  /**
   * Adds the calendars only the rendered sidebar knows about.
   *
   * Birthdays and Tasks are shown there and are in no list Google sends, so without this
   * an account has no name or colour for either, and a contact's birthday falls back to
   * the account's own colour.
   *
   * It adds and never updates. Everything else comes from the page's own data, which
   * states the name Google shows and the colour it paints; this runs after the paint,
   * and overwriting from the sidebar put a calendar's colour back to a value measured to
   * differ from what Google paints.
   *
   * Returns whether the page had drawn any rows to read. A read that finds none is a
   * sidebar that has not painted yet rather than an account with no calendars, which is
   * what `syncCalendarMetadataAfterPaint` waits on.
   */
  public async syncCalendarMetadata(accountId: AccountId): Promise<boolean> {
    if (this.mainWindow.isDestroyed?.()) return false;
    const account = this.accounts.find((a) => a.id === accountId);
    const view = this.pool.view(accountId);
    if (!account || !viewIsAlive(view)) return false;

    try {
      const provider = new DOMCalendarMetadataProvider(view);
      const calendars = await provider.fetchCalendars();
      if (this.mainWindow.isDestroyed?.() || !viewIsAlive(view)) return false;
      if (!calendars || calendars.length === 0) return false;

      const current = account.calendars ?? [];
      const updatedMap = new Map(current.map((c) => [c.id, c]));
      let hasChanges = false;

      // Only the calendars nothing else reports. `calendar-list.ts` reads the rest off the
      // page Google served, which states the name it shows and the colour it paints;
      // this runs later and would otherwise overwrite both with what the sidebar renders,
      // which has been measured wrong on colour. What it alone can see is Birthdays and
      // Tasks: Google shows them in the sidebar and serves neither as a calendar.
      for (const cal of calendars) {
        if (updatedMap.has(cal.id)) continue;
        hasChanges = true;
        updatedMap.set(cal.id, {
          id: cal.id,
          name: cal.name || cal.id,
          color: cal.color || account.color,
        });
      }

      if (hasChanges || !account.calendars) {
        account.calendars = Array.from(updatedMap.values());
        const knownIds = new Set(account.calendarIds ?? []);
        for (const cal of account.calendars) {
          knownIds.add(cal.id);
        }
        account.calendarIds = Array.from(knownIds);

        saveAccounts(this.accounts);
        this.onAccountsChanged?.();
      }
      return true;
    } catch (e) {
      // Settings then lists calendars by raw id instead of by name.
      log.warn(`Could not sync calendar metadata for ${accountId}:`, e);
      return false;
    }
  }

  /**
   * Reads the sidebar's calendar rows once it has drawn them.
   *
   * `did-finish-load` is the document settling, not the sidebar painting, and the rows this
   * needs arrive some time after. A single wait has to guess, and both guesses are wrong:
   * too short and a slow paint loses Birthdays and Tasks for the whole session, because an
   * empty read returns early and nothing looks again; too long and every load pays it. So
   * we look at once and then back off, which reaches further than the fixed wait did while
   * spending far less of it.
   */
  private async syncCalendarMetadataAfterPaint(accountId: AccountId): Promise<void> {
    if (this.metadataSyncsInFlight.has(accountId)) return;
    this.metadataSyncsInFlight.add(accountId);
    try {
      let delay = 250;
      for (;;) {
        if (await this.syncCalendarMetadata(accountId)) return;
        if (this.mainWindow.isDestroyed?.()) return;
        const view = this.pool.view(accountId);
        // A page that has left Calendar, or gone entirely, has no sidebar to wait for.
        if (!viewIsAlive(view)) return;
        if (!view.webContents.getURL().startsWith(`${CALENDAR_BASE_URL}/calendar/`)) return;
        if (delay > 2000) return;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, delay);
          timer.unref?.();
        });
        delay *= 2;
      }
    } finally {
      this.metadataSyncsInFlight.delete(accountId);
    }
  }

  /** Fired when an account's calendar set grows, so a running poller can pick it up. */
  public onCalendarIdsChanged?: (accountId: AccountId, calendarIds: string[]) => void;

  public updateAccount(
    accountId: AccountId,
    fields: { name?: string; color?: string; browserProfile?: string },
  ): void {
    const account = this.accounts.find((a) => a.id === accountId);
    if (!account) return;

    const name = fields.name?.trim();
    if (name) account.name = name;
    if (fields.color) account.color = fields.color;
    if (fields.browserProfile !== undefined) account.browserProfile = fields.browserProfile;

    saveAccounts(this.accounts);
    this.onAccountsChanged?.();
  }

  public reorderAccounts(accountIds: AccountId[]): void {
    const reordered = accountIds
      .map((id) => this.accounts.find((a) => a.id === id))
      .filter((a): a is CalendarAccount => a !== undefined);
    if (reordered.length !== this.accounts.length) return;
    this.accounts = reordered;
    saveAccounts(this.accounts);
    this.onAccountsChanged?.();
  }

  /** Clears one partition's cookies and storage without touching the others. */
  public async resetSession(accountId: AccountId): Promise<void> {
    const account = this.accounts.find((a) => a.id === accountId);
    if (!account) return;

    log.info(`Resetting session data for account ${accountId}`);
    this.pool.forgetSuspendedUrl(accountId);
    await session.fromPartition(account.partition).clearStorageData();

    const view = this.pool.view(accountId);
    if (viewIsAlive(view)) {
      view.webContents.loadURL(CALENDAR_LOGIN_URL);
    }
  }

  /**
   * Rebuilds the active account view through the pool, rather than calling
   * `webContents.reload()`.
   *
   * Serves the Settings toggles that change Google's own layout and the
   * wake-from-sleep handler. A reload request does not come here: `Cmd+R` rebuilds
   * the window, because a view rebuild is what failed to clear a blank one.
   */
  public reloadActive(): void {
    if (!this.activeAccountId) return;
    this.rebuildAccountView(this.activeAccountId);
  }

  /**
   * Rebuilds an account view from scratch through the pool.
   *
   * Closes the dead WebContents, creates a fresh replacement view,
   * updates layout, and navigates it back to the route the user was on.
   */
  public rebuildAccountView(accountId: AccountId): WebContentsView | undefined {
    log.info(`Rebuilding account view for ${accountId}`);
    const view = this.pool.rebuildView(accountId, {
      fallbackUrl: CALENDAR_LOGIN_URL,
      onLayout: () => this.updateLayout(),
    });
    if (view) {
      this.onAccountsChanged?.();
    }
    return view;
  }

  // MARK: - Importing

  /**
   * Imports an `.ics` file into one account, through Google Calendar's own Import pane.
   *
   * The pane is driven in a view of its own rather than in the account's, so the user's
   * calendar stays on the day they were looking at. That view shares the account's
   * partition, so it is the same signed-in session Google sees; it is never added to the
   * window, and it is destroyed either way.
   *
   * When the pane cannot be driven to a confirmed result, the same pane is put on screen
   * in the account's own view with the file already in its input. A changed page then
   * costs the user a click rather than the feature.
   */
  public async importIcsFile(accountId: AccountId, filePath: string): Promise<IcsImportOutcome> {
    const account = this.accounts.find((a) => a.id === accountId);
    if (!account)
      return { kind: 'unconfirmed', reason: uiString('dialog.ics.reason.accountMissing') };

    log.info(`Importing an .ics file into account ${accountId}`);
    const worker = this.createAccountView(account);
    // Laid out, though never shown: Google renders the pane against the viewport, and a
    // zero-sized one leaves the controls unrendered for the selectors to miss.
    const [width, height] = this.mainWindow.getContentSize();
    const settings = loadSettings();
    worker.setBounds(
      layoutCalendarView(width, height, {
        sidebarVisible: settings.sidebarVisible,
      }),
    );

    let outcome: IcsImportOutcome;
    try {
      outcome = await runImport(worker, filePath);
    } catch (error) {
      log.error('Import failed while driving the pane:', error);
      outcome = { kind: 'unconfirmed', reason: uiString('dialog.ics.reason.paneUnavailable') };
    } finally {
      releaseDebugger(worker);
      if (viewIsAlive(worker)) worker.webContents.close();
    }

    if (outcome.kind === 'unconfirmed') await this.revealImportPane(accountId, filePath);
    return outcome;
  }

  /**
   * Subscribes an account to a webcal / iCal feed using Google's "From URL" pane.
   */
  public async subscribeWebcal(
    accountId: AccountId,
    feedUrl: string,
  ): Promise<WebcalSubscriptionOutcome> {
    const account = this.accounts.find((a) => a.id === accountId);
    if (!account) {
      return { kind: 'unconfirmed', reason: uiString('dialog.webcal.reason.accountMissing') };
    }

    log.info(`Subscribing to webcal feed in account ${accountId}: ${redactUrl(feedUrl)}`);
    const worker = this.createAccountView(account);
    const [width, height] = this.mainWindow.getContentSize();
    const settings = loadSettings();
    worker.setBounds(
      layoutCalendarView(width, height, {
        sidebarVisible: settings.sidebarVisible,
      }),
    );

    let outcome: WebcalSubscriptionOutcome;
    try {
      outcome = await runWebcalSubscription(worker, feedUrl);
    } catch (error) {
      log.error('Webcal subscription failed while driving the pane:', error);
      outcome = { kind: 'unconfirmed', reason: uiString('dialog.webcal.reason.paneUnavailable') };
    } finally {
      if (viewIsAlive(worker)) worker.webContents.close();
    }

    if (outcome.kind === 'unconfirmed') {
      await this.revealWebcalPane(accountId, feedUrl);
    }
    return outcome;
  }

  /**
   * Shows the From URL pane in the account's own view, optionally with a feed URL already entered.
   */
  async revealWebcalPane(accountId: AccountId, feedUrl = ''): Promise<void> {
    this.switchAccount(accountId);
    const view = this.pool.view(accountId);
    if (!viewIsAlive(view)) return;

    log.info(`Falling back to the on-screen From URL pane for account ${accountId}`);
    try {
      await prepareWebcalPane(view, feedUrl);
    } catch (error) {
      log.error('Could not prepare the on-screen webcal pane:', error);
    }
  }

  /**
   * Shows the Import pane in the account's own view, file already loaded.
   *
   * The fallback, and deliberately a full navigation: the user is being handed a page to
   * finish by hand, so it has to be the page they are looking at.
   */
  private async revealImportPane(accountId: AccountId, filePath: string): Promise<void> {
    this.switchAccount(accountId);
    const view = this.pool.view(accountId);
    if (!viewIsAlive(view)) return;

    log.info(`Falling back to the on-screen import pane for account ${accountId}`);
    try {
      await preparePane(view, filePath);
    } catch (error) {
      log.error('Could not prepare the on-screen import pane:', error);
    } finally {
      releaseDebugger(view);
    }
  }
}

/** Where the account preload is, relative to the bundled `dist/`. */
export function calendarPreloadPath(): string {
  const preload = path.join(__dirname, 'calendar-preload.js');
  // Returned either way, because there is nothing better to return. Without
  // the preload nothing sets the Chrome identity and no IPC comes back from
  // the page, and nothing else in the app would ever point here.
  if (!fs.existsSync(preload)) {
    log.error(`No preload script at ${preload}; the account views will not report back`);
  }
  return preload;
}
