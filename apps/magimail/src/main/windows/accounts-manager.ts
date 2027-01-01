import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  app,
  BaseWindow,
  WebContentsView,
  webFrameMain,
  type WebFrameMain,
  session,
} from 'electron';
import {
  type AccountConfig,
  nextAccountColor,
  AccountChrome,
  findAccountByIdOrEmail,
  TOOLBAR_HEIGHT,
  configureGoogleSession,
  isNetworkLoadFailure,
  DOM_DRIVE_PREAMBLE,
  getGoogleSurfaceColor,
  RendererPool,
  SUSPEND_NEVER,
  viewIsAlive,
  unwrapRedirectors,
  type OpenExternalUrlOptions,
  type AccountId,
} from '@magic-apps/core';
import { openExternalUrl } from '../platform/links.js';
import {
  GMAIL_LOGIN_URL,
  type DomUnreadReport,
  type NotificationCategory,
} from '../../lib/constants.js';
import { composeGmailCss, getSubframeDarkModeCss, getSubframeLightModeCss } from '../../lib/css.js';
import { injectGmailStyles } from './inject-gmail-styles.js';
import { createComposeWindowOptions } from '../../lib/window.js';
import { getCssOverride } from '../owners/css-override/css-override.js';
import { uiString } from '../../lib/strings.js';
import { openDetachedThreadWindow } from './compose.js';
import { BackgroundActionHost } from './background-action-host.js';
import { ThreadActionsController, type ThreadAction } from './thread-actions.js';
import {
  createNewAccount,
  type AccountChange,
  type AccountStore,
} from '../owners/accounts/account-store.js';
import type { AppSettings } from '../owners/settings/settings-store.js';
import { pressRefreshControl } from '../thread-actions/sync-driver.js';
import {
  type MailboxSources,
  type MailboxWindowHost,
  sweepOrphanedMailboxState,
} from '../owners/mailbox/index.js';
import {
  attachNativeToolbar,
  updateNativeToolbarAccounts,
  setNativeToolbarItemEnabled,
  setNativeToolbarShareUrl,
} from '../native/native-toolbar.js';
import { ToolbarStateController, scanReplyControlsFromView } from './toolbar-state.js';
import { SharePrintController } from './share-print.js';
import { CalendarSourceResolver } from './calendar-source-resolver.js';
import { type ComposeFields, populateComposeFields } from './compose-fields.js';
import { DOM_ACTION_MAP, domAction } from '../../lib/dom-labels.js';
import { extractThreadIdFromUrl, isThreadUrl } from '../../lib/thread-url.js';
import { observeGmailSyncState } from '../owners/mailbox/gmail-sync-state.js';
import {
  filterAccountsByFocus,
  getActiveFocusFilter,
  isAccountDisabledByFocus,
  isAccountExcludedByFocus,
  setFocusFilter as setActiveFocusFilter,
  type FocusFilterState,
} from '../owners/focus-filter/focus-filter-manager.js';
import { createLogger, redactUrl } from '@magic-apps/core/logger';

const composeLog = createLogger('Compose');
const log = createLogger('Accounts');

/** Clears one account's cookies and site storage. Needs no view, so it works with no window. */
export async function clearAccountSession(account: AccountConfig): Promise<void> {
  // Log before the wipe so the line marks the account whose cookies are gone.
  log.info(`Resetting the session for ${account.id} (${account.partition})`);
  await session.fromPartition(account.partition).clearStorageData();
}

/**
 * The compose fields a failed pop-out was given, by name and not by value.
 *
 * A timeout loses the whole draft, so the log says how much was lost without writing a
 * recipient, subject or body into `main.log`.
 */
function describeFields(fields: ComposeFields): string {
  const present = Object.entries(fields)
    .filter(([, value]) => Boolean(value))
    .map(([key]) => key);
  return present.length > 0 ? present.join(', ') : 'none';
}

/** Re-exported for this app's callers. */
export { SUSPEND_NEVER };

/**
 * Gmail's read/unread toggle in the message list.
 *
 * Gmail renders both `div[act="1"]` (Mark as read) and `div[act="2"]` (Mark as
 * unread) and lays out only the one the selection's state calls for, so
 * whichever is on screen *is* the toggle. A thread only ever offers `act="2"`,
 * because opening a thread is what marks it read. Both numbers are hand-authored
 * by Gmail and read at runtime, so the map holds them as hooks.
 */
const READ_TOGGLE_ACTIONS = ['markUnread', 'markRead'] as const;

/** Re-exported for this app's callers. The actions themselves live in the thread-action controller. */
export { THREAD_ACTIONS, TRIAGE_ACTIONS, asThreadAction } from './thread-actions.js';
export type { ThreadAction } from './thread-actions.js';

/**
 * Deletes partition directories no configured account uses.
 *
 * An account id is a uuid, so a removed account's partition is orphaned: nothing ever signs
 * in to it again, and its cookies are a Google session left on disk for the life of the
 * install. `removeAccount` clears the one it just removed; this catches a crash between the
 * two, and runs before any account-named session is created so nothing holds the files
 * open. Only `magimail_account_*` directories are considered.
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
    if (!entry.isDirectory() || !entry.name.startsWith('magimail_account_')) continue;
    if (keep.has(entry.name)) continue;
    try {
      fs.rmSync(path.join(root, entry.name), { recursive: true, force: true });
      log.info(`Pruned the partition of a removed account: ${entry.name}`);
    } catch (err) {
      log.warn(`Could not prune the partition ${entry.name}:`, err);
    }
  }
}

/** The settings the manager reads and writes. */
export interface AccountsSettingsStore {
  loadSettings: () => AppSettings;
  saveSetting: (key: string, value: unknown) => AppSettings;
}

export class AccountsManager {
  /** The app's configured accounts, owned by main and outliving this window. */
  private readonly store: AccountStore;
  private readonly unsubscribeStore: () => void;
  private activeAccountId: AccountId | undefined;
  /** The account a cold-launch link named, resolved in `initialize()`. */
  private requestedInitialAccountId?: AccountId;
  /** Thread URL a cold-launch `open` link targets before the first view builds. */
  private requestedInitialThread?: { threadId: string; url: string };
  private pendingInitialUrl?: { accountId: AccountId; url: string };
  private pendingInitialThread?: { accountId: AccountId; threadId: string };
  private readonly pool: RendererPool<AccountConfig, WebContentsView>;
  private mainWindow: BaseWindow;
  private preloadPath: string;
  private readonly settingsStore: AccountsSettingsStore;
  private themeManager?: import('../owners/theme/theme-manager.js').ThemeManager;
  private earlyCssKeys: Map<WebContentsView, string> = new Map();
  private signInDetected: Set<string> = new Set();
  private pendingComposeResolve: ((win: import('electron').BrowserWindow) => void) | null = null;
  /** The shared chrome around each account view. */
  private readonly chrome: AccountChrome<AccountConfig>;
  /** Wakes account views for background actions, and sizes them while they run. */
  private readonly actionHost: BackgroundActionHost;
  /** Owns the mail action queue and the thread popout, behind its own port to this window. */
  private readonly threadActions: ThreadActionsController;
  /**
   * The configured accounts, the active account or the Focus changed.
   *
   * Main redraws the surfaces you navigate with (the application menu and the Settings
   * list) from this report, and with them the surfaces that pull attention, because those
   * follow the same focused list.
   */
  public onAccountsChanged?: () => void;
  public onGmailSignIn?: (accountId: AccountId) => void;
  /** A different account is on screen, so whatever was following the old one must follow this. */
  public onAccountSwitched?: (accountId: AccountId) => void;
  /** The process-lifetime owner of the mailbox sources; this window supplies its views. */
  private readonly mailboxes?: MailboxSources;
  private readonly mailboxHost?: MailboxWindowHost;
  /** Draws the toolbar state from the active view and reports it to the native side. */
  private readonly toolbarState: ToolbarStateController;
  /** The print, PDF and share paths for the open thread. */
  private readonly sharePrint: SharePrintController;
  /** Turns a Google Calendar event source link into the thread it names. */
  private readonly calendarSource: CalendarSourceResolver;

  public onThreadStateChanged?: (isThread: boolean) => void;
  public onHistoryChanged?: () => void;

  constructor(
    mainWindow: BaseWindow,
    preloadPath: string,
    settingsStore: AccountsSettingsStore,
    store: AccountStore,
    themeManager?: import('../owners/theme/theme-manager.js').ThemeManager,
    mailboxes?: MailboxSources,
  ) {
    this.mainWindow = mainWindow;
    this.preloadPath = preloadPath;
    this.settingsStore = settingsStore;
    this.store = store;
    this.activeAccountId = this.accounts[0]?.id;
    this.themeManager = themeManager;
    this.mailboxes = mailboxes;
    this.sharePrint = new SharePrintController({
      activeView: () => this.getActiveWebContentsView(),
      activeAccount: () => this.getActiveAccount(),
      accounts: () => this.accounts,
      mainWindow: () => this.mainWindow,
      preloadPath: () => this.preloadPath,
      viewForAccount: (accountId) => this.getWebContentsViewForAccount(accountId),
      resolveActionAccount: (accountId) => this.resolveActionAccountId(accountId),
    });
    this.calendarSource = new CalendarSourceResolver({
      mainWindow: () => this.mainWindow,
      preloadPath: () => this.preloadPath,
      accounts: () => this.accounts,
      activeAccountId: () => this.activeAccountId,
      performThreadAction: (accountId, messageId) =>
        this.performThreadAction(accountId, messageId, 'open'),
    });
    this.toolbarState = new ToolbarStateController({
      activeView: () => this.getActiveWebContentsView(),
      resolveShareLink: () => this.sharePrint.getShareableThreadLink(),
      setItemEnabled: setNativeToolbarItemEnabled,
      setShareUrl: setNativeToolbarShareUrl,
      scanReplyControls: () => scanReplyControlsFromView(this.getActiveWebContentsView()),
      onThreadStateChanged: (isThread) => this.onThreadStateChanged?.(isThread),
    });

    this.pool = new RendererPool<AccountConfig, WebContentsView>(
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
        // The key of the stylesheet injected into this view. The sidebar report the page
        // produced goes with it: a report with no page behind it would pin the absent
        // categories to whatever Gmail last showed, with no renderer left to correct them.
        onRelease: (accountId, view) => {
          this.earlyCssKeys.delete(view);
          this.mailboxes?.forgetDomReport(accountId);
          if (this.pendingInitialThread?.accountId === accountId) {
            this.pendingInitialThread = undefined;
          }
          if (this.pendingInitialUrl?.accountId === accountId) {
            this.pendingInitialUrl = undefined;
          }
          this.threadActions.releaseView(view);
        },
        rememberUrl: (url) => (url.startsWith('https://mail.google.com') ? url : undefined),
      },
      {
        suspendDelayMinutes: this.settingsStore.loadSettings().inactiveAccountSuspendMinutes,
        log,
      },
    );

    this.chrome = new AccountChrome<AccountConfig>({
      window: () => this.mainWindow,
      accounts: { list: () => this.store.list(), save: (list) => this.store.save(list) },
      settings: this.settingsStore,
      activeAccountId: () => this.activeAccountId,
      viewFor: (accountId) => this.pool.view(accountId),
      appName: 'Magimail',
      serviceName: 'Gmail',
      isDark: () => this.themeManager?.isDark() ?? false,
      translate: uiString,
      signedInUrlPrefix: 'https://mail.google.com/mail/',
      injectSubframeCss: (frame) => this.injectSubframeCss(frame),
      log,
    });

    this.actionHost = new BackgroundActionHost({
      mainWindow: () => this.mainWindow,
      activeAccountId: () => this.activeAccountId,
      wakeForAction: (accountId, options) => this.pool.wakeForAction(accountId, options),
      attachedSummary: () => this.pool.attachedSummary(),
      updateLayout: () => this.updateLayout(),
    });

    this.threadActions = new ThreadActionsController(
      {
        accounts: () => this.accounts,
        activeAccountId: () => this.activeAccountId,
        viewFor: (accountId) => this.pool.view(accountId),
        isAccountLoaded: (accountId) => this.pool.isAccountLoaded(accountId),
        switchAccount: (accountId, options) => this.switchAccount(accountId, options),
        getMailboxSource: (accountId) => this.mailboxes?.getMailboxSource(accountId),
        showWindow: () => this.mainWindow.show(),
        focusWindow: () => this.mainWindow.focus(),
        pendingInitialThread: () => this.pendingInitialThread,
        clearPendingInitialThread: () => {
          this.pendingInitialThread = undefined;
        },
      },
      this.actionHost,
    );

    if (mailboxes) {
      this.mailboxHost = {
        getView: (accountId) => this.getWebContentsViewForAccount(accountId),
        wake: (accountId, options) => this.actionHost.wakeForAction(accountId, true, options),
        holdMailAction: (accountId, threadId, action) => {
          this.threadActions.queueMailAction({
            accountId,
            messageId: threadId,
            action,
            queuedAt: Date.now(),
          });
        },
        handleMailboxChanged: () => this.notifyToolbar(),
      };
      mailboxes.setWindowHost(this.mailboxHost);
    }
    this.unsubscribeStore = this.store.onChanged((change) => this.handleStoreChange(change));
  }

  /** The app's canonical account list, read from the long-lived store. */
  private get accounts(): AccountConfig[] {
    return this.store.list();
  }

  /** Stops following the account store and detaches this window from the sources. */
  public dispose(): void {
    this.unsubscribeStore();
    if (this.mailboxes && this.mailboxHost) {
      this.mailboxes.detachWindowHost(this.mailboxHost);
    }
  }

  private handleStoreChange(change: AccountChange): void {
    if (change.type === 'added') {
      configureGoogleSession(session.fromPartition(change.account.partition));
    } else if (change.type === 'removed') {
      this.dropAccountView(change.account.id);
    }
    this.notifyToolbar();
    this.onAccountsChanged?.();
  }

  /** Releases the window-side state for an account the store no longer has. */
  private dropAccountView(accountId: AccountId): void {
    if (this.pendingInitialThread?.accountId === accountId) {
      this.pendingInitialThread = undefined;
    }
    if (this.pendingInitialUrl?.accountId === accountId) {
      this.pendingInitialUrl = undefined;
    }
    this.threadActions.dropAccount(accountId);
    this.pruneFocusFilterForAccount(accountId);
    this.pool.removeView(accountId);
    // The sign-in marker and the chrome bookkeeping are keyed by the account too; none of it is
    // wiped by the account being gone, so a stale entry would otherwise outlive the account.
    this.signInDetected.delete(accountId);
    this.chrome.forgetAccount(accountId);
  }

  /** Drops a removed account from the active Focus Filter. */
  private pruneFocusFilterForAccount(accountId: AccountId): void {
    const filter = getActiveFocusFilter();
    if (!filter?.activeAccountIds.includes(accountId)) return;
    const remaining = filter.activeAccountIds.filter((id) => id !== accountId);
    setActiveFocusFilter(remaining.length > 0 ? { ...filter, activeAccountIds: remaining } : null);
  }

  private setUnread(
    accountId: AccountId,
    unreadCount: number,
    badgeUnreadCount = unreadCount,
  ): void {
    this.store.updateRuntime(accountId, (account) => {
      account.unreadCount = Math.max(0, unreadCount);
      account.badgeUnreadCount = Math.max(0, badgeUnreadCount);
    });
  }

  public getAccounts(): AccountConfig[] {
    return [...this.accounts];
  }

  /**
   * Every account, always.
   *
   * The switcher and the Accounts menu are how you navigate between mailboxes,
   * so a Focus Filter never removes a row from them — losing the way back to an
   * inbox is a worse failure than seeing one you are currently ignoring. Focus
   * state reaches those surfaces as emphasis instead, via `isAccountExcludedByFocus`
   * and `isAccountDisabledByFocus`.
   */
  public getVisibleAccounts(): AccountConfig[] {
    return [...this.accounts];
  }

  /**
   * Only the accounts the active Focus Filter includes.
   *
   * This is the list for surfaces whose job is to pull attention — the menu bar
   * popover, the widgets and the dock badge. Suppressing them is the point of a
   * Focus Filter, and none of them is a way to reach a mailbox, so dropping a
   * row costs nothing.
   */
  public getFocusedAccounts(): AccountConfig[] {
    return filterAccountsByFocus(this.accounts, getActiveFocusFilter());
  }

  public setFocusFilter(filter: FocusFilterState | null): void {
    setActiveFocusFilter(filter);

    // Only a *disabled* account forces a move. Being merely de-emphasised must
    // never yank the window out from under someone mid-read, which is what
    // switching on any exclusion used to do.
    const activeAccountId = this.activeAccountId;
    if (activeAccountId && isAccountDisabledByFocus(activeAccountId)) {
      const reachable = this.accounts.filter((a) => !isAccountDisabledByFocus(a.id));
      if (reachable.length > 0) {
        this.switchAccount(reachable[0].id);
        // A completed switch has already notified the toolbar and surfaces; a deferred
        // one has not, and needs the Focus report below.
        if (this.activeAccountId !== activeAccountId) return;
      }
    }

    this.notifyToolbar();
    // One report carries the whole change: main rebuilds the menu and Settings list from
    // `onAccountsChanged` and publishes the tray, widgets and dock badge there too, so
    // announcing the unread total as well would write those surfaces twice.
    this.onAccountsChanged?.();
  }

  public getActiveAccountId(): AccountId | undefined {
    return this.activeAccountId;
  }

  public getActiveAccount(): AccountConfig | undefined {
    return this.accounts.find((a) => a.id === this.activeAccountId);
  }

  public getActiveWebContentsView(): WebContentsView | undefined {
    const accountId = this.activeAccountId;
    return accountId ? this.pool.view(accountId) : undefined;
  }

  public getWebContentsViewForAccount(accountId: AccountId): WebContentsView | undefined {
    return this.pool.view(accountId);
  }

  public getMainWindow(): BaseWindow {
    return this.mainWindow;
  }

  /** The outbound print, PDF and share paths, wired to this window's accounts. */
  public sharePrintController(): SharePrintController {
    return this.sharePrint;
  }

  /** The Google Calendar event source link resolver for this window's accounts. */
  public calendarSourceResolver(): CalendarSourceResolver {
    return this.calendarSource;
  }

  /**
   * Names the account a cold-launch link asked for, before `initialize()`.
   *
   * Called from `createMainWindow` before the first view exists. `initialize()`
   * resolves it, so an id that is no longer configured falls through to the last
   * active account.
   */
  public setInitialAccountId(
    accountId: AccountId | undefined,
    initialThread?: { threadId: string; url: string },
  ): void {
    this.requestedInitialAccountId = accountId;
    this.requestedInitialThread = initialThread;
  }

  /**
   * Records the account on screen so a plain relaunch returns to it.
   *
   * Called on the way out rather than on every switch, so an ordinary member switch
   * costs no settings write and boot still sees what a normal quit left behind.
   */
  public persistActiveAccount(): void {
    if (!this.activeAccountId) return;
    if (this.settingsStore.loadSettings().lastActiveAccountId === this.activeAccountId) return;
    this.settingsStore.saveSetting('lastActiveAccountId', this.activeAccountId);
  }

  public initialize(): void {
    const initial = this.chrome.resolveInitialAccountId(this.requestedInitialAccountId);
    this.activeAccountId = initial.id;
    log.info(
      `Initializing with ${this.accounts.length} account(s), active=${this.activeAccountId} ` +
        `(requested=${this.requestedInitialAccountId ?? 'none'}, source=${initial.source})`,
    );
    attachNativeToolbar(this.mainWindow);

    // Configure every account's partition, not only the ones that get a view.
    //
    // This is load-bearing for background notifications. The mailbox poller fetches
    // the feed through session.fromPartition() from the main process, so an
    // account that is never opened still needs its clean User-Agent and header
    // sanitisation installed — otherwise Google sees an Electron client on the
    // feed request. Before views became lazy this happened as a side effect of
    // createAccountView running for every account at startup.
    pruneOrphanPartitions(this.accounts.map((a) => a.partition));
    sweepOrphanedMailboxState(this.accounts.map((a) => a.id));
    for (const account of this.accounts) {
      configureGoogleSession(session.fromPartition(account.partition));
    }

    // Only the active account gets a view. The rest are created on first
    // switch — see ensureAccountView.
    const initialThread = this.requestedInitialThread;
    const requestedAccountId = this.requestedInitialAccountId;
    this.requestedInitialThread = undefined;
    if (
      initialThread &&
      this.activeAccountId &&
      (initial.source === 'launch link' || (!requestedAccountId && this.accounts.length === 1))
    ) {
      this.pendingInitialUrl = { accountId: this.activeAccountId, url: initialThread.url };
      this.pendingInitialThread = {
        accountId: this.activeAccountId,
        threadId: initialThread.threadId,
      };
    }
    if (this.activeAccountId) this.switchAccount(this.activeAccountId);

    // No drag WebContentsView: the NSToolbar attached above sits over the
    // titlebar strip in the native view hierarchy and receives those mouse
    // events itself, so a -webkit-app-region:drag view underneath never saw
    // them (Electron #43320). AppKit drags the window from the toolbar's empty
    // space for free. Re-adding one costs a whole sandboxed renderer (~79MB).

    // 4. Update layouts on window resize
    this.mainWindow.on('resize', () => {
      this.updateLayout();
    });

    // Which account counts as focused, and so which poller runs fast and which sub-feeds
    // it is told about, changes with the window's state as well as with the account.
    this.mainWindow.on('focus', () => this.syncActiveAccountFocus());
    this.mainWindow.on('blur', () => this.syncActiveAccountFocus());
    this.mainWindow.on('minimize', () => this.syncActiveAccountFocus());
    this.mainWindow.on('restore', () => this.syncActiveAccountFocus());
    this.mainWindow.on('hide', () => this.syncActiveAccountFocus());
    this.mainWindow.on('show', () => this.syncActiveAccountFocus());

    // A hidden window means nothing on screen is worth a
    // renderer, so the active account starts ageing out too. Showing the window
    // again cancels that and resumes it.
    this.mainWindow.on('hide', () => this.handleWindowHidden());
    this.mainWindow.on('show', () => {
      this.pool.handleWindowShown();
      // Deferred, because the tray shows the window *before* asking for a
      // specific account (see tray.showAccount / tray.showThread). Restoring
      // synchronously here would resurrect and reload the outgoing account
      // moments before it is switched away from again. By the microtask the
      // caller's own switchAccount has already run, so this only has to cover
      // the case where nobody asked for anything.
      queueMicrotask(() => {
        const activeAccountId = this.activeAccountId;
        if (!this.pool.isWindowVisible() || !activeAccountId) return;
        if (this.isAccountLoaded(activeAccountId)) return;
        this.switchAccount(activeAccountId);
      });
    });

    this.updateLayout();

    // Re-inject styles on theme change instead of full page reload
    if (this.themeManager) {
      this.themeManager.onThemeChanged = () => {
        for (const [, view] of this.pool.entries()) {
          if (viewIsAlive(view)) {
            this.injectEarlyCss(view).catch(() => {});
            this.chrome.injectAllSubframes(view);
          }
        }
        // Update window background when transparency is off
        const settings = this.settingsStore.loadSettings();
        if (!settings.transparentBackground) {
          this.mainWindow.setBackgroundColor(
            getGoogleSurfaceColor(Boolean(this.themeManager?.isDark())),
          );
        }
      };
    }
  }

  private buildSubframeCss(): string {
    if (this.themeManager?.isDark()) {
      return getSubframeDarkModeCss();
    } else {
      return getSubframeLightModeCss();
    }
  }

  private async injectSubframeCss(frame: WebFrameMain): Promise<void> {
    if (frame.isDestroyed()) return;
    const css = this.buildSubframeCss();
    const code = `(()=>{try{let s=document.getElementById('magimail-subframe-styles');if(!s){s=document.createElement('style');s.id='magimail-subframe-styles';(document.head||document.documentElement).appendChild(s);}s.textContent=${JSON.stringify(css)};}catch(e){}})()`;
    try {
      await frame.executeJavaScript(code);
    } catch {
      // Ignore if frame is navigating or destroyed
    }
  }

  private buildFullCss(): string {
    // --css-override replaces the composed stylesheet outright, so what lands
    // on the page is exactly what the file says and nothing is quietly merged
    // in behind it. See css-override.ts.
    const override = getCssOverride();
    if (override !== null) return override;
    const settings = this.settingsStore.loadSettings();
    return composeGmailCss({
      darkMode: this.themeManager?.isDark() ?? false,
      hideAds: settings.hidePromotionAds,
      hideSidebar: settings.hideSidebar,
    });
  }

  private async injectEarlyCss(view: WebContentsView): Promise<void> {
    // Remove previous early CSS if it exists
    const oldKey = this.earlyCssKeys.get(view);
    if (oldKey) {
      view.webContents.removeInsertedCSS(oldKey).catch(() => {});
    }
    // Logged here rather than at the four call sites, which all discard it.
    // This failing is the most visible defect the app has -- light Gmail in
    // dark mode, or the sidebar and ads back -- and it produced no line.
    try {
      const key = await view.webContents.insertCSS(this.buildFullCss(), { cssOrigin: 'user' });
      this.earlyCssKeys.set(view, key);
    } catch (err) {
      log.error('Could not inject the early CSS; the page will render unstyled:', err);
    }
  }

  private createAccountView(account: AccountConfig): WebContentsView {
    configureGoogleSession(session.fromPartition(account.partition));

    const view = new WebContentsView({
      webPreferences: {
        preload: this.preloadPath,
        partition: account.partition,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        spellcheck: true,
        // `backgroundThrottling` stays at its default. Disabling it stops
        // Electron's hidden-view patch from reaching `DelegatedFrameHost::WasShown`,
        // so a view shown after a spell with nothing attached can produce no frame.
        // The mailbox-change hints a detached view used to keep warm only ever
        // accelerated the badge for the mailbox on screen, and the mailbox poller,
        // which owns the count outright, keeps running against the partition session
        // regardless of whether a renderer exists.
      },
    });
    view.setBackgroundColor('#00000000');

    // Records the page's own `/sync/` request headers for the direct triage write.
    // Registered before the first load, so the first `/sync/` the page makes is captured.
    observeGmailSyncState(view.webContents.session, account.partition);

    // Inject full CSS at navigation commit — before first paint.
    view.webContents.on('did-navigate', (_event, url) => {
      log.info(`Account ${account.id} navigated to:`, redactUrl(url));
      this.injectEarlyCss(view).catch(() => {});
    });

    // Style, show, and track Gmail-opened compose pop-outs
    view.webContents.on('did-create-window', (newWin) => {
      newWin.once('ready-to-show', () => {
        app.focus({ steal: true });
        newWin.show();
        newWin.focus();
        newWin.webContents.focus();
      });
      const settings = this.settingsStore.loadSettings();
      newWin.webContents.on('dom-ready', () => {
        injectGmailStyles(newWin.webContents, {
          darkMode: this.themeManager?.isDark() ?? false,
          hideAds: settings.hidePromotionAds,
          hideSidebar: settings.hideSidebar,
        });
      });
      // External links open in system browser
      newWin.webContents.setWindowOpenHandler(({ url: childUrl }) => {
        if (
          childUrl.startsWith('https://mail.google.com') ||
          childUrl.startsWith('https://accounts.google.com')
        ) {
          return { action: 'allow' };
        }
        const target = unwrapRedirectors(childUrl);
        const activeAcc = this.accounts.find((a) => a.id === this.activeAccountId);
        void openExternalUrl(target, this.settingsStore, this.outboundLinkOptions(activeAcc));
        return { action: 'deny' };
      });

      // Resolve any pending compose popout promise
      if (this.pendingComposeResolve) {
        this.pendingComposeResolve(newWin);
        this.pendingComposeResolve = null;
      }
    });

    // Inject subframe styles whenever a child frame finishes loading
    view.webContents.on(
      'did-frame-finish-load',
      (_event, isMainFrame, frameProcessId, frameRoutingId) => {
        if (!isMainFrame) {
          const frame = webFrameMain.fromId(frameProcessId, frameRoutingId);
          if (frame) {
            this.injectSubframeCss(frame).catch(() => {});
          }
        }
      },
    );

    // Intercept window opens
    view.webContents.setWindowOpenHandler(({ url }) => {
      // Compose windows — Gmail uses /popout for Cmd+click compose,
      // and view=cm for window.open compose. Match both.
      if (url.includes('view=cm') || url.includes('/popout')) {
        return {
          action: 'allow',
          overrideBrowserWindowOptions: createComposeWindowOptions({
            preloadPath: this.preloadPath,
            partitionName: account.partition,
          }),
        };
      }

      // Calendar source link (events created from Gmail)
      if (url.includes('extsrc=cal') || url.includes('plid=')) {
        void this.calendarSource.resolve(account.id, url);
        return { action: 'deny' };
      }

      // Thread pop-out (Gmail thread URL opened via Shift+click)
      if (
        url.startsWith('https://mail.google.com/mail/') &&
        !url.includes('view=cm') &&
        (url.includes('#inbox/') ||
          url.includes('#thread/') ||
          url.includes('#sent/') ||
          url.includes('#all/'))
      ) {
        openDetachedThreadWindow(
          this.preloadPath,
          account.partition,
          this.getAccounts(),
          this.settingsStore,
          url,
          this.themeManager,
        );
        return { action: 'deny' };
      }

      // Authentic Gmail print view (user clicked print inside Gmail's own UI)
      if (url.includes('view=pt')) {
        this.sharePrint.printUrl(url, account.id).catch(() => {});
        return { action: 'deny' };
      }

      // Gmail print view, popups, and other internal windows
      if (url.startsWith('https://mail.google.com') || url === 'about:blank') {
        return { action: 'allow' };
      }

      const isGoogleAuth =
        url.startsWith('https://accounts.google.com') ||
        url.startsWith('https://myaccount.google.com') ||
        url.startsWith('https://workspace.google.com');

      if (isGoogleAuth) {
        view.webContents.loadURL(url);
        return { action: 'deny' };
      }

      const target = unwrapRedirectors(url);
      log.info(`Account ${account.id} opening in the browser:`, redactUrl(target));
      void openExternalUrl(target, this.settingsStore, this.outboundLinkOptions(account));
      return { action: 'deny' };
    });

    // Intercept in-app navigation
    view.webContents.on('will-navigate', (event, url) => {
      const isGoogleAuthOrMail =
        url.startsWith('https://mail.google.com') ||
        url.startsWith('https://accounts.google.com') ||
        url.startsWith('https://myaccount.google.com') ||
        url.startsWith('https://workspace.google.com');

      if (!isGoogleAuthOrMail) {
        event.preventDefault();
        const target = unwrapRedirectors(url);
        log.info(`Account ${account.id} navigating out to the browser:`, redactUrl(target));
        void openExternalUrl(target, this.settingsStore, this.outboundLinkOptions(account));
      }
    });

    // Detect first successful Gmail sign-in (navigated to authenticated inbox)
    view.webContents.on('did-navigate', (_event, url) => {
      this.chrome.clearFailedUrl(account.id, url);
      if (url.startsWith('https://mail.google.com/mail/') && !this.signInDetected.has(account.id)) {
        this.signInDetected.add(account.id);
        this.mailboxes?.setAccountAuthRequired(account.id, false);
        this.onGmailSignIn?.(account.id);
      }
      if (account.id === this.activeAccountId) {
        this.updateToolbarActionState();
        this.onHistoryChanged?.();
      }
      this.threadActions.onViewThreadNavigation(account.id, view, url);
    });

    view.webContents.on('did-stop-loading', () => {
      this.chrome.captureAccountEmail(account.id, view.webContents);
      this.threadActions.onViewThreadNavigation(account.id, view);
    });

    view.webContents.on('did-navigate-in-page', (_event, url) => {
      if (account.id === this.activeAccountId) {
        this.updateToolbarActionState(url);
        this.onHistoryChanged?.();
      }
      this.threadActions.onViewThreadNavigation(account.id, view, url);
    });

    view.webContents.on('page-title-updated', () => {
      this.threadActions.onViewThreadNavigation(account.id, view);
    });

    // Handle offline / network load failures on main frame
    view.webContents.on(
      'did-fail-load',
      (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        if (!isMainFrame || errorCode === -3) return; // -3 is ERR_ABORTED

        if (isNetworkLoadFailure(errorCode)) {
          log.warn(
            `Account ${account.id} is offline: ${errorCode} ${errorDescription} at`,
            redactUrl(validatedURL),
          );
          this.chrome.handleLoadFailure(account.id, view, validatedURL);
          return;
        }

        // Anything else leaves the pane on whatever it was showing, with no
        // offline page to explain it. The code is the whole diagnosis.
        log.error(
          `Account ${account.id} failed to load: ${errorCode} ${errorDescription} at`,
          redactUrl(validatedURL),
        );
      },
    );

    return view;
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
    this.threadActions.suspendAll();
    this.pool.suspendAllAccounts();
  }

  /** Whether an account currently has a live renderer. */
  public isAccountLoaded(accountId: AccountId): boolean {
    return this.pool.isAccountLoaded(accountId);
  }

  public switchAccount(accountId: AccountId, options: { bypassHold?: boolean } = {}): void {
    const targetAccount = findAccountByIdOrEmail(this.accounts, accountId);
    if (!targetAccount) return;
    const resolvedAccountId = targetAccount.id;

    // A thread open can hold another account on screen; the new controller decides whether
    // this switch lands now, is deferred until the open lands, or supersedes a waiting one.
    if (!this.threadActions.shouldSwitchNow(resolvedAccountId, options.bypassHold ?? false)) {
      return;
    }

    log.info(`Switching active account to ${resolvedAccountId}`);
    this.activeAccountId = resolvedAccountId;
    const activeView = this.pool.attachOnly(resolvedAccountId);

    this.updateLayout();

    // Load URL only after view is attached and has full window bounds. A
    // resumed account returns to where it was rather than to the inbox, unless
    // a cold-launch thread link asked for a specific thread directly.
    if (activeView) {
      const pendingUrl =
        this.pendingInitialUrl?.accountId === resolvedAccountId
          ? this.pendingInitialUrl.url
          : undefined;
      if (pendingUrl) {
        this.pendingInitialUrl = undefined;
        this.pool.forgetSuspendedUrl(resolvedAccountId);
      }
      const firstLoad = this.pool.firstLoadUrl(resolvedAccountId, pendingUrl ?? GMAIL_LOGIN_URL);
      if (firstLoad) activeView.webContents.loadURL(firstLoad);
    }

    this.notifyToolbar();
    this.updateToolbarActionState();
    const effective = this.getEffectiveUnreadForAccount(resolvedAccountId);
    this.setUnread(resolvedAccountId, effective);
    // Rebuilds the application menu, which marks the account being viewed, and publishes
    // the attention surfaces from the same focused list. Switching was the one account
    // change that notified nothing; reporting the unread total as well would write those
    // surfaces twice for one switch.
    this.onAccountsChanged?.();
    this.onAccountSwitched?.(resolvedAccountId);
    this.syncActiveAccountFocus();
  }

  /**
   * Tells the mailbox owner which account is on screen and whether its window is active.
   *
   * The owner keeps that with the mailbox state and pushes it to every poller, so the account
   * on screen runs its fast cadence and the rest keep their configured interval.
   */
  private syncActiveAccountFocus(): void {
    const windowActive =
      !this.chrome.windowIsGone() &&
      this.mainWindow.isFocused() &&
      !this.mainWindow.isMinimized() &&
      this.mainWindow.isVisible();
    this.mailboxes?.setActiveAccount(this.activeAccountId, windowActive);
  }

  /**
   * Selects an account and points its view at a URL.
   *
   * The two halves belong together: `switchAccount` picks the account and wakes its
   * renderer, loading `resumeUrl`, and the load then gives it the destination. The
   * tray's search field is the one caller; sequencing the two itself would leave a
   * search on a suspended account reading an active view that is not there.
   */
  public openInAccount(accountId: AccountId | undefined, url: string): void {
    this.pendingInitialThread = undefined;
    this.pendingInitialUrl = undefined;
    if (url.includes('extsrc=cal') || url.includes('plid=')) {
      void this.calendarSource.resolve(accountId, url);
      return;
    }
    const targetAccount = findAccountByIdOrEmail(this.accounts, accountId);
    if (accountId && !targetAccount) {
      log.warn(`Named account ${accountId} is not configured; navigation dropped`);
      return;
    }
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
   * Presses Gmail's toolbar refresh control in any open WebContentsView.
   */
  public async pressGmailRefreshControl(accountId?: AccountId): Promise<void> {
    if (accountId) {
      const view = this.getWebContentsViewForAccount(accountId);
      await pressRefreshControl(view?.webContents);
    } else {
      for (const account of this.accounts) {
        const view = this.getWebContentsViewForAccount(account.id);
        await pressRefreshControl(view?.webContents);
      }
    }
  }

  /** The unread count the account's mailbox source reports, or the last one it carried. */
  public getEffectiveUnreadForAccount(accountId: AccountId): number {
    return (
      this.mailboxes?.getEffectiveUnreadForAccount(accountId) ??
      this.accounts.find((a) => a.id === accountId)?.unreadCount ??
      0
    );
  }

  /** Records the sidebar report the account's page produced. */
  public handleDomUnreadUpdate(accountId: AccountId, report: DomUnreadReport): void {
    this.mailboxes?.handleDomUnreadReport(accountId, report);
  }

  /** Categories the account needs the Atom sub-feeds for, because its page does not count them. */
  public getAbsentCategoriesForAccount(accountId: AccountId): NotificationCategory[] {
    return this.mailboxes?.getAbsentCategoriesForAccount(accountId) ?? [];
  }

  /** Recomputes the sub-feeds every account needs, after the notification settings changed. */
  public recalculateMissingCategories(): void {
    this.mailboxes?.recalculateMissingCategories();
  }

  /**
   * How a link should leave this app, for one account.
   *
   * Reads settings each time rather than caching: the user can change any of it while the window is
   * open, and a link clicked a second later should follow the new answer.
   */
  private outboundLinkOptions(account?: AccountConfig): OpenExternalUrlOptions {
    const settings = this.settingsStore.loadSettings();
    return {
      browser: settings.openLinksIn,
      account,
    };
  }

  /** Reloads the active account's failed URL when the network returns. */
  public handleNetworkStatusChange(isOnline: boolean): void {
    this.chrome.handleNetworkStatusChange(isOnline);
  }

  /** Resolves the account that owns a given webContents id, if any. */
  public getAccountIdForWebContentsId(webContentsId: number): AccountId | undefined {
    for (const [accountId, view] of this.pool.entries()) {
      if (viewIsAlive(view) && view.webContents.id === webContentsId) {
        return accountId;
      }
    }
    return undefined;
  }

  public updateLayout(): void {
    const [width, height] = this.mainWindow.getContentSize();

    const activeAccountId = this.activeAccountId;
    const activeView = activeAccountId ? this.pool.view(activeAccountId) : undefined;
    if (activeView) {
      activeView.setBounds({
        x: 0,
        y: TOOLBAR_HEIGHT,
        width,
        height: Math.max(0, height - TOOLBAR_HEIGHT),
      });
    }
  }

  public notifyToolbar(): void {
    updateNativeToolbarAccounts(
      this.getVisibleAccounts().map((a) => ({
        ...a,
        excludedByFocus: isAccountExcludedByFocus(a.id),
        disabledByFocus: isAccountDisabledByFocus(a.id),
      })),
      this.activeAccountId,
    );
  }

  /**
   * Reloads the active account view.
   *
   * Rebuilds the view through the pool rather than calling `webContents.reload()`,
   * so an account whose WebContents or compositor has stopped presenting recovers
   * cleanly when the user hits Cmd+R or chooses Reload from the menu.
   */
  public reloadActiveView(): void {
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
      fallbackUrl: GMAIL_LOGIN_URL,
      onLayout: () => this.updateLayout(),
    });
    if (view) {
      this.onAccountsChanged?.();
    }
    return view;
  }

  /**
   * Reload the account on screen after the machine wakes, waking it if it went to sleep.
   *
   * A window hidden over the sleep has had its renderer released, which is what left
   * most resume wakes reloading nothing. The plain `reloadActiveView` stays a no-op in
   * that state on purpose: a settings change that just needs styles re-injected should
   * not spend a Gmail load on an account nobody is looking at.
   */
  public reloadActiveViewOnResume(): void {
    void this.reloadActiveAccountOnResume();
  }

  private async reloadActiveAccountOnResume(): Promise<void> {
    const accountId = this.activeAccountId;
    if (!accountId) return;
    // The reload replaces the resume URL, so there is nothing to wait on.
    const woken = await this.actionHost.wakeForAction(accountId, false);
    if (!woken) return;
    const { view, release } = woken;
    try {
      view.webContents.reload();
    } finally {
      release();
    }
  }

  public reapplyStyles(): void {
    for (const [, view] of this.pool.entries()) {
      if (viewIsAlive(view)) {
        this.injectEarlyCss(view).catch(() => {});
        this.chrome.injectAllSubframes(view);
      }
    }
  }

  /**
   * Clears one account's cookies and site storage, then returns its view to the
   * sign-in page. Other accounts' partitions are untouched.
   *
   * Named by id rather than "active" because the Settings → Accounts button acts on
   * the account selected in its list, which is not necessarily the one on screen.
   */
  public async resetSession(accountId: AccountId): Promise<void> {
    const account = this.accounts.find((a) => a.id === accountId);
    if (!account) return;
    await clearAccountSession(account);
    const view = this.pool.view(account.id);
    if (viewIsAlive(view)) {
      view.webContents.loadURL(GMAIL_LOGIN_URL);
    }
  }

  public focusSearchInActiveView(): void {
    void this.focusSearchInActiveAccount();
  }

  private async focusSearchInActiveAccount(): Promise<void> {
    const accountId = this.activeAccountId;
    if (!accountId) return;
    const woken = await this.actionHost.wakeForAction(accountId);
    if (!woken) return;
    const { view, release } = woken;
    try {
      await view.webContents.executeJavaScript(`
        ${DOM_DRIVE_PREAMBLE}
        (() => {
          const found = findAction(document, ${JSON.stringify(domAction('search'))});
          if (found.el) {
            found.el.focus();
            found.el.select();
          }
        })();
      `);
    } catch (err) {
      log.warn(`Search focus failed on ${accountId}:`, err);
    } finally {
      release();
    }
  }

  /**
   * The account an action naming an account resolves to.
   *
   * A named id or address that matches no configured account resolves to nothing rather than
   * the active account: falling back would act in an account the caller never named. An
   * action that named no account at all still uses the active one.
   */
  private resolveActionAccountId(targetAccountId?: AccountId): AccountId | undefined {
    if (!targetAccountId) return this.activeAccountId;
    const account = findAccountByIdOrEmail(this.accounts, targetAccountId);
    if (!account) {
      log.warn(`Named account ${targetAccountId} is not configured; action dropped`);
      return undefined;
    }
    return account.id;
  }

  public async triggerMailAction(
    action:
      | 'archive'
      | 'trash'
      | 'markRead'
      | 'markUnread'
      | 'compose'
      | 'reply'
      | 'replyAll'
      | 'forward',
    targetAccountId?: AccountId,
  ): Promise<boolean> {
    const accountId = this.resolveActionAccountId(targetAccountId);
    if (!accountId) return false;

    // One lookup drives all of these. The map resolves each action through the
    // band it belongs to: a strong hook where Gmail left one (`act`, `gh`,
    // `name`), a localised label where it left only the control's own name. An
    // action resolves through exactly one band, never a fallback chain, so a
    // hook miss is a miss rather than a guess at a label. Reply, Reply to all
    // and Forward are labels; the rest are hooks. See docs/shared/dom-labels.md.
    const actionEntry = DOM_ACTION_MAP.actions[action];
    if (!actionEntry) return false;

    const woken = await this.actionHost.wakeForAction(accountId);
    if (!woken) return false;
    const { view, release } = woken;

    try {
      const clicked = await view.webContents.executeJavaScript(`
        ${DOM_DRIVE_PREAMBLE}
        (() => {
          const found = findAction(document, ${JSON.stringify(actionEntry)});
          if (!found.el) return false;
          found.el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
          found.el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
          found.el.click();
          return true;
        })();
      `);
      if (!clicked) {
        // A view that was created for a suspended account had no URL, and a
        // control can be absent for other reasons too; the warn is the only
        // trace a dropped action leaves.
        log.warn(`No ${action} control in ${accountId}'s view; nothing was clicked`);
      }
      return clicked;
    } catch (err) {
      log.warn(`Could not drive ${action} on ${accountId}:`, err);
      return false;
    } finally {
      release();
    }
  }

  /** Kept as a delegate: main, the menu bar, the notification and the popover row reach the
   * thread-action controller through this method, and the deep-link and protocol-link readers
   * mock the manager's surface. */
  public performThreadAction(
    accountId: AccountId,
    messageId: string,
    action: ThreadAction,
  ): Promise<boolean> {
    return this.threadActions.performThreadAction(accountId, messageId, action);
  }

  /** Kept as a delegate for the same callers that open a popout from outside the controller. */
  public openThreadPopout(accountId: AccountId, threadId: string): Promise<boolean> {
    return this.threadActions.openThreadPopout(accountId, threadId);
  }

  public toggleReadState(): void {
    void this.toggleReadStateInActiveAccount();
  }

  private async toggleReadStateInActiveAccount(): Promise<void> {
    const accountId = this.activeAccountId;
    if (!accountId) return;
    const woken = await this.actionHost.wakeForAction(accountId);
    if (!woken) return;
    const { view, release } = woken;
    try {
      const clicked = await view.webContents.executeJavaScript(`
        ${DOM_DRIVE_PREAMBLE}
        (() => {
          // Gmail renders both controls and lays out only the one the
          // selection's state calls for, so whichever is on screen *is* the
          // toggle: mark as unread for something read, mark as read for
          // something unread. A thread only ever offers mark as unread.
          const actions = ${JSON.stringify(READ_TOGGLE_ACTIONS.map((name) => domAction(name)))};
          let el = null;
          for (const action of actions) {
            el = findAction(document, action).el;
            if (el) break;
          }
          if (!el) return false;
          el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
          el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
          el.click();
          return true;
        })();
      `);
      if (!clicked) {
        log.warn(`No read control in ${accountId}'s view; nothing was clicked`);
      }
    } catch (err) {
      log.warn(`Read toggle failed on ${accountId}:`, err);
    } finally {
      release();
    }
  }

  /**
   * Opens a Gmail compose pop-out window. If composeParams is provided
   * (e.g. 'to=x&su=y'), opens via window.open with a pre-filled URL.
   * Otherwise Cmd+clicks the Compose button for a blank compose.
   * Both paths reuse Gmail's loaded session.
   *
   * `accountId` is the account to compose from, and a caller that has just picked one must
   * pass it. Reading the active account instead loses the pick whenever `switchAccount`
   * deferred, which it does while a thread open is holding the active account: the pop-out
   * would then compose from the account still on screen. A link may name an account by email,
   * so the id is resolved here the way every other route resolves it.
   */
  public async triggerComposePopout(
    fieldsOrParams?: ComposeFields | string,
    accountId?: AccountId,
  ): Promise<import('electron').BrowserWindow | null> {
    let fields: ComposeFields | undefined;
    if (typeof fieldsOrParams === 'string') {
      const search = new URLSearchParams(fieldsOrParams);
      fields = {
        to: search.get('to') || undefined,
        cc: search.get('cc') || undefined,
        bcc: search.get('bcc') || undefined,
        subject: search.get('su') || search.get('subject') || undefined,
        body: search.get('body') || undefined,
      };
    } else if (fieldsOrParams && typeof fieldsOrParams === 'object') {
      fields = fieldsOrParams;
    }

    const targetAccountId = this.resolveActionAccountId(accountId);
    if (!targetAccountId) return null;
    const woken = await this.actionHost.wakeForAction(targetAccountId);
    if (!woken) return null;
    const { view, release } = woken;

    const promise = new Promise<import('electron').BrowserWindow | null>((resolve) => {
      this.pendingComposeResolve = resolve;
      setTimeout(() => {
        if (this.pendingComposeResolve === resolve) {
          // The window is what carries the fields, so a timeout loses them. Say which ones,
          // because the user sees only a blank window they never asked for.
          if (fields && Object.values(fields).some(Boolean)) {
            composeLog.warn(
              `Timeout — compose window did not appear; dropping fields ${describeFields(fields)}`,
            );
          } else {
            composeLog.info('Timeout — compose window did not appear');
          }
          this.pendingComposeResolve = null;
          resolve(null);
        }
      }, 15000);
    });

    // Cmd+click Gmail's Compose button to open native pop-out (/popout)
    // with fallback to window.open if Compose button is not yet rendered
    view.webContents
      .executeJavaScript(
        `
      ${DOM_DRIVE_PREAMBLE}
      (() => {
        const found = findAction(document, ${JSON.stringify(domAction('compose'))});
        if (found.el) {
          found.el.dispatchEvent(new MouseEvent('click', {
            bubbles: true, cancelable: true, metaKey: true
          }));
          return true;
        }
        window.open('https://mail.google.com/mail/u/0/?view=cm&fs=1&tf=1', '_blank', 'width=720,height=770');
        return false;
      })();
    `,
      )
      .catch(() => {});

    try {
      const composeWin = await promise;
      if (composeWin && fields) {
        await populateComposeFields(composeWin, fields);
      }

      return composeWin;
    } finally {
      release();
    }
  }

  public addAccount(name: string, color?: string): AccountConfig {
    const account = createNewAccount(name, color ?? nextAccountColor(this.accounts));
    log.info(`Adding account ${account.id}`);
    this.store.add(account);
    // No view yet — a brand new account gets one when it is first switched to.
    // Its partition still needs configuring for the poller that main.ts starts
    // straight away; that poller reports 401 until the user signs in.
    if (!this.activeAccountId) {
      // With no account on screen, the new one is the only thing to show and its
      // view is where the Google sign-in lives. switchAccount notifies the rest.
      this.switchAccount(account.id);
    }
    return account;
  }

  public removeAccount(accountId: AccountId): boolean {
    if (this.accounts.length <= 1) return false;
    const index = this.accounts.findIndex((a) => a.id === accountId);
    if (index === -1) return false;

    log.info(`Removing account ${accountId}`);
    const removingActive = this.activeAccountId === accountId;
    if (removingActive) {
      const fallback = this.accounts.find((a) => a.id !== accountId);
      // A route hold must not keep the window on an account that is going away.
      if (fallback) this.switchAccount(fallback.id, { bypassHold: true });
    }
    // Persist before the removal is announced, so a store listener never sees the
    // removed account as the active or remembered one.
    if (removingActive || this.settingsStore.loadSettings().lastActiveAccountId === accountId) {
      this.settingsStore.saveSetting('lastActiveAccountId', this.activeAccountId ?? '');
    }
    this.store.remove(accountId);
    return true;
  }

  // MARK: - Thread state and history

  public isThreadUrl(url: string): boolean {
    return isThreadUrl(url);
  }

  public extractThreadIdFromUrl(url: string): string | null {
    return extractThreadIdFromUrl(url);
  }

  public isThreadOpenSync(url?: string): boolean {
    if (url) return this.isThreadUrl(url);
    const view = this.getActiveWebContentsView();
    if (!viewIsAlive(view)) return false;
    return this.isThreadUrl(view.webContents.getURL());
  }

  public updateToolbarActionState(target?: boolean | string): void {
    this.toolbarState.updateToolbarActionState(target);
  }

  public goBack(): boolean {
    const view = this.getActiveWebContentsView();
    if (!viewIsAlive(view)) return false;

    const currentUrl = view.webContents.getURL();
    if (this.isThreadUrl(currentUrl)) {
      const backAction = domAction('back');
      log.info(`Exiting thread view ${currentUrl} via Back action`);
      void view.webContents
        .executeJavaScript(
          `
        ${DOM_DRIVE_PREAMBLE}
        (() => {
          const found = findAction(document, ${JSON.stringify(backAction)});
          if (found && found.el) {
            // Gmail returns focus to the thread's row as the list comes back, and a
            // focused element is scrolled into view. Left alone that drags the list
            // away from where it was when the thread opened; scrolling the list back
            // afterwards loses the same place a second time. Focus still moves, it
            // just must not scroll, and the override lasts only for the transition.
            const originalFocus = HTMLElement.prototype.focus;
            HTMLElement.prototype.focus = function (options) {
              return originalFocus.call(this, Object.assign({}, options, { preventScroll: true }));
            };
            try {
              found.el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
              found.el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
              found.el.click();
              found.el.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, cancelable: true }));
              found.el.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false, cancelable: true }));
              if (typeof found.el.blur === 'function') found.el.blur();
            } finally {
              setTimeout(() => {
                HTMLElement.prototype.focus = originalFocus;
              }, 500);
            }
            return true;
          }
          return false;
        })()
      `,
        )
        .then((clicked) => {
          if (!clicked && viewIsAlive(view) && view.webContents.navigationHistory.canGoBack()) {
            view.webContents.navigationHistory.goBack();
          }
        });
      return true;
    }

    if (view.webContents.navigationHistory.canGoBack()) {
      view.webContents.navigationHistory.goBack();
      return true;
    }

    return false;
  }

  public goForward(): boolean {
    const view = this.getActiveWebContentsView();
    if (viewIsAlive(view) && view.webContents.navigationHistory.canGoForward()) {
      view.webContents.navigationHistory.goForward();
      return true;
    }
    return false;
  }

  public canGoBack(): boolean {
    const view = this.getActiveWebContentsView();
    if (!viewIsAlive(view)) return false;
    if (view.webContents.navigationHistory.canGoBack()) return true;
    return this.isThreadUrl(view.webContents.getURL());
  }

  public canGoForward(): boolean {
    const view = this.getActiveWebContentsView();
    return Boolean(viewIsAlive(view) && view.webContents.navigationHistory.canGoForward());
  }
}
