import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  app,
  BaseWindow,
  BrowserWindow,
  WebContentsView,
  webFrameMain,
  type WebFrameMain,
  session,
  dialog,
  clipboard,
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
  googleGmailConversationLink,
  magimailThreadLink,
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
  showNativeSharingPicker,
  setNativeToolbarShareUrl,
} from '../native/native-toolbar.js';
import { ToolbarStateController, scanReplyControlsFromView } from './toolbar-state.js';
import { type ComposeFields, populateComposeFields } from './compose-fields.js';
import { DOM_ACTION_MAP, domAction } from '../../lib/dom-labels.js';
import {
  createShareTempDir,
  removeShareTempDir,
  writeIntoShareTempDir,
} from '../platform/share-staging.js';
import {
  RESOLVER_THREAD_ID_PROBE,
  THREAD_ID_PRELUDE,
  extractThreadIdFromUrl,
  isThreadReference,
  isThreadUrl,
} from '../../lib/thread-url.js';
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
    this.toolbarState = new ToolbarStateController({
      activeView: () => this.getActiveWebContentsView(),
      resolveShareLink: () => this.getShareableThreadLink(),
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
        void this.resolveCalendarEventSource(account.id, url);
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
        this.printUrl(url, account.id).catch(() => {});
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
      void this.resolveCalendarEventSource(accountId, url);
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

  // MARK: - Outbound Sharing & Authentic Print / PDF

  public isThreadUrl(url: string): boolean {
    return isThreadUrl(url);
  }

  public extractThreadIdFromUrl(url: string): string | null {
    return extractThreadIdFromUrl(url);
  }

  /**
   * Resolves a Google Calendar source link (`extsrc=cal&plid=...`) to its originating Gmail
   * thread and opens it natively in the main window.
   *
   * Calendar events created automatically from Gmail (flights, reservations, deliveries) embed
   * a link back to Gmail using Google's server-side `plid` token. Loading this directly in a browser
   * opens a stripped-down standalone webview without Gmail chrome.
   *
   * Here, we load the link in a background window scoped to the target account's session partition,
   * extract the real thread identifier from the loaded page's DOM or URL, close the temporary window,
   * and route the main window directly to `#inbox/<threadId>` via `performThreadAction`.
   *
   * If resolution fails or times out, the resolver window is cleanly destroyed without opening
   * extraneous windows or altering navigation state.
   */
  public async resolveCalendarEventSource(
    accountId: AccountId | undefined,
    sourceUrl: string,
  ): Promise<boolean> {
    const targetAccountId = this.resolveActionAccountId(accountId);
    if (!targetAccountId) return false;
    const account = this.accounts.find((a) => a.id === targetAccountId);
    if (!account) return false;
    const target = account.id;

    log.info(`Resolving calendar event source for ${target}:`, redactUrl(sourceUrl));

    if (this.mainWindow) {
      if (typeof this.mainWindow.isMinimized === 'function' && this.mainWindow.isMinimized()) {
        this.mainWindow.restore();
      }
      if (typeof this.mainWindow.show === 'function') {
        this.mainWindow.show();
      }
      if (typeof this.mainWindow.focus === 'function') {
        this.mainWindow.focus();
      }
    }

    const immediateId = this.extractThreadIdFromUrl(sourceUrl);
    if (immediateId) {
      log.info(`Immediate thread ID ${immediateId} extracted from URL for ${target}`);
      return await this.performThreadAction(target, immediateId, 'open');
    }

    let resolverWin: BrowserWindow | null = null;
    let resolved = false;
    let cleanupTimer: NodeJS.Timeout | null = null;
    const deadline = Date.now() + 5000;

    const cleanup = () => {
      if (cleanupTimer) {
        clearTimeout(cleanupTimer);
        cleanupTimer = null;
      }
      if (resolverWin) {
        if (typeof resolverWin.isDestroyed !== 'function' || !resolverWin.isDestroyed()) {
          try {
            resolverWin.destroy();
          } catch {
            // Ignore destruction error
          }
        }
        resolverWin = null;
      }
    };

    const extractThreadIdProbe = RESOLVER_THREAD_ID_PROBE;

    const extractThreadIdFromPage = async (waitForDom = false): Promise<string | null> => {
      if (!resolverWin) return null;
      if (typeof resolverWin.isDestroyed === 'function' && resolverWin.isDestroyed()) return null;
      try {
        const liveUrl =
          typeof resolverWin.webContents?.getURL === 'function'
            ? resolverWin.webContents.getURL()
            : '';
        const urlId = this.extractThreadIdFromUrl(liveUrl);
        if (urlId) return urlId;

        if (typeof resolverWin.webContents?.executeJavaScript === 'function') {
          const script = waitForDom
            ? `${DOM_DRIVE_PREAMBLE}
               ${THREAD_ID_PRELUDE}
               (async () => await waitUntil(${extractThreadIdProbe}, {
                 quietMs: 0,
                 timeoutMs: ${Math.max(100, deadline - Date.now())},
                 label: 'cal-source',
               }))()`
            : `${THREAD_ID_PRELUDE}
               ${extractThreadIdProbe}()`;
          const domId = await resolverWin.webContents.executeJavaScript(script);

          if (domId && typeof domId === 'string' && domId.trim().length >= 10) {
            return domId.trim();
          }
        }
      } catch {
        // executeJavaScript may fail during navigations or page unloads
      }
      return null;
    };

    const tryResolve = async (waitForDom = false) => {
      if (resolved) return;
      const threadId = await extractThreadIdFromPage(waitForDom);
      if (threadId && !resolved) {
        resolved = true;
        cleanup();
        log.info(`Resolved calendar event source to thread ${threadId} for ${target}`);
        await this.performThreadAction(target, threadId, 'open');
      }
    };

    try {
      resolverWin = new BrowserWindow({
        show: false,
        width: 1024,
        height: 768,
        webPreferences: {
          preload: this.preloadPath,
          partition: account.partition,
          contextIsolation: false,
          nodeIntegration: false,
          sandbox: false,
        },
      });

      if (resolverWin.webContents && typeof resolverWin.webContents.on === 'function') {
        resolverWin.webContents.on('did-navigate', () => {
          void tryResolve();
        });
        resolverWin.webContents.on('did-navigate-in-page', () => {
          void tryResolve();
        });
        resolverWin.webContents.on('did-finish-load', () => {
          void tryResolve(true);
        });
      }

      cleanupTimer = setTimeout(() => {
        if (!resolved) {
          resolved = true;
          cleanup();
          log.warn(
            `Could not resolve thread ID for calendar event source ${redactUrl(sourceUrl)} on ${target}`,
          );
        }
      }, 5000);
      cleanupTimer.unref?.();

      if (typeof resolverWin.loadURL === 'function') {
        await resolverWin.loadURL(sourceUrl);
      } else if (typeof resolverWin.webContents?.loadURL === 'function') {
        await resolverWin.webContents.loadURL(sourceUrl);
      }
      return true;
    } catch (err) {
      if (resolved) return true;
      log.warn(`Failed to initialize resolver window for ${redactUrl(sourceUrl)}:`, err);
      cleanup();
      return false;
    }
  }

  public async isThreadOpen(): Promise<boolean> {
    return this.isThreadOpenSync();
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

  /**
   * The link a share offers for the open thread: `googlegmail://conversation/?conversationID=…`,
   * which opens on a phone and here.
   *
   * The form needs the thread as a number, and Gmail's hash carries a legacy hex id or an opaque
   * `FMfcgz…` depending on the route. The page's heading has the canonical reference, so that is
   * asked first and the URL is the fallback. A thread whose id cannot become one falls back to the
   * https permalink.
   */
  public async getShareableThreadLink(): Promise<string | null> {
    const view = this.getActiveWebContentsView();
    if (!viewIsAlive(view)) return null;

    const web = this.webThreadLinkFrom(view);
    if (!web) return null;

    const ref = await this.sharedThreadRef(view, web);
    const shared = ref ? googleGmailConversationLink(ref, this.getActiveAccount()?.email) : null;
    return shared ?? web;
  }

  /**
   * The same thread on `magimail://`, which is the local and automation form.
   *
   * Not a share: this one is for the person at this Mac, pasting it into a Shortcut, Raycast
   * or a terminal. It is the only way to obtain the form at all, since a `magimail://` link
   * carries the thread alone and nothing on screen shows it.
   *
   * Placed here rather than beside the shared link because it has the same problem: the
   * thread's id has to be read from the page, and the page is the async part.
   */
  public async getThreadAppLink(): Promise<string | null> {
    const view = this.getActiveWebContentsView();
    if (!viewIsAlive(view)) return null;

    const web = this.webThreadLinkFrom(view);
    if (!web) return null;

    const ref = await this.sharedThreadRef(view, web);
    return ref ? magimailThreadLink(ref, this.getActiveAccount()?.email) : null;
  }

  /**
   * The thread reference both outbound forms describe.
   *
   * The page is preferred because its heading carries the canonical `thread-f:<decimal>`
   * for every thread, while the hash keeps whichever spelling the route that opened it
   * used. A legacy hex id converts to the number the shared form needs; an opaque
   * `FMfcgz…` id does not, so without the page read those threads could only be shared as
   * https. `thread-url.ts` reads the URL, and both forms go through here so they cannot
   * name different threads.
   */
  private async sharedThreadRef(view: WebContentsView, viewUrl: string): Promise<string | null> {
    const fromPage = await this.threadPermRef(view);
    const fromUrl = this.extractThreadIdFromUrl(viewUrl);
    // The page is preferred, but only when its reference is one the shared form can use: a
    // page reading `thread-a:r-…` names no number, and the URL's id may still carry one.
    if (fromPage && googleGmailConversationLink(fromPage)) return fromPage;
    return fromUrl ?? fromPage;
  }

  /**
   * The same thread as an https permalink, for a recipient with neither app installed.
   *
   * The address the view is showing, which Gmail resolves for every thread however its id
   * is spelled.
   */
  public getWebThreadLink(): string | null {
    const view = this.getActiveWebContentsView();
    if (!viewIsAlive(view)) return null;
    return this.webThreadLinkFrom(view);
  }

  /** The https permalink for a view's current page, or null when it is not showing a thread. */
  private webThreadLinkFrom(view: WebContentsView): string | null {
    const currentUrl = view.webContents.getURL();
    return this.isThreadUrl(currentUrl) ? currentUrl : null;
  }

  /**
   * The canonical `thread-f:<decimal>` reference the open thread's heading carries.
   *
   * Read from the page rather than the URL because Gmail draws the permalink heading for
   * every thread, while the hash keeps whichever id form the route that opened it used.
   * The legacy attribute is the fallback for a page that has not drawn the permalink
   * heading yet, and is a hex id this returns as it stands for the caller to convert.
   *
   * Returns null rather than throwing when the page cannot be asked, which is the case for
   * a view mid-teardown; the caller then falls back to the URL.
   */
  private async threadPermRef(view: WebContentsView): Promise<string | null> {
    try {
      const ref = await view.webContents.executeJavaScript(`
        ${DOM_DRIVE_PREAMBLE}
        (() => {
          const heading = document.querySelector('h2[data-thread-perm-id]');
          const perm = heading && heading.getAttribute('data-thread-perm-id');
          if (perm && perm.trim()) return perm.trim();
          const legacy = document.querySelector('[data-legacy-thread-id]');
          const hex = legacy && legacy.getAttribute('data-legacy-thread-id');
          return hex && hex.trim() ? hex.trim() : null;
        })()
      `);
      return typeof ref === 'string' && ref.trim() ? ref.trim() : null;
    } catch {
      return null;
    }
  }

  public async getThreadSubject(accountId?: AccountId): Promise<string> {
    const target = accountId ?? this.activeAccountId;
    const view = target ? this.pool.view(target) : undefined;
    if (!viewIsAlive(view)) return 'Email';

    try {
      const title = await view.webContents.executeJavaScript(`
        ${DOM_DRIVE_PREAMBLE}
        (() => {
          // Ordered, not comma-joined: document order would let the legacy fallback
          // win over the permanent id it is only a fallback for. The minified class
          // that used to be matched on is deliberately gone — the document title,
          // which carries the subject, remains below for a thread that renders
          // neither attribute.
          const subjectEl = resolveOrdered([
            'h2[data-thread-perm-id]',
            '[data-legacy-thread-id] h2',
          ]);
          if (subjectEl && subjectEl.textContent && subjectEl.textContent.trim()) {
            return subjectEl.textContent.trim();
          }
          const docTitle = document.title || '';
          const cleaned = docTitle
            .replace(/\\s*-\\s*[^\\s@]+@[^\\s@]+\\s*-\\s*Gmail$/i, '')
            .replace(/\\s*-\\s*Gmail$/i, '')
            .trim();
          return cleaned || 'Email';
        })()
      `);
      return title || 'Email';
    } catch {
      return 'Email';
    }
  }

  public showNoEmailSelectedDialog(): void {
    dialog.showMessageBox(this.mainWindow as unknown as BrowserWindow, {
      type: 'info',
      title: uiString('dialog.noEmailSelected.title'),
      message: uiString('dialog.noEmailSelected.message'),
      detail: uiString('dialog.noEmailSelected.detail'),
      buttons: [uiString('dialog.ok')],
    });
  }

  public async getAuthenticPrintUrl(accountId?: AccountId): Promise<string | null> {
    const targetAccountId = this.resolveActionAccountId(accountId);
    if (!targetAccountId) return null;
    const view = this.pool.view(targetAccountId);
    if (!viewIsAlive(view)) return null;

    const currentUrl = view.webContents.getURL();
    if (!this.isThreadUrl(currentUrl)) return null;

    // Every account in Magimail runs in its own isolated persist: partition sandbox,
    // where its single authenticated session is always user index 0 (/u/0/).
    const uIndex = '0';

    // 1. Resolve authentic thread identifier from the live DOM (e.g. "Print all" link or perm ID)
    try {
      const domAffordance = await view.webContents.executeJavaScript(`
        (() => {
          // Check for "Print all" link or button in the thread DOM
          const printLinks = Array.from(
            document.querySelectorAll('a[href*="view=pt"], [data-href*="view=pt"]'),
          );
          for (const el of printLinks) {
            const href = el.getAttribute('href') || el.getAttribute('data-href') || '';
            if (href) {
              try {
                const parsed = new URL(href, window.location.origin);
                const permthid = parsed.searchParams.get('permthid');
                if (permthid) return { permthid };
                const th = parsed.searchParams.get('th');
                if (th) return { th };
                if (parsed.searchParams.get('view') === 'pt') {
                  return { rawUrl: parsed.href };
                }
              } catch {}
            }
          }

          // Check for thread perm ID attribute (e.g. h2[data-thread-perm-id])
          const permIdEl = document.querySelector('[data-thread-perm-id]');
          if (permIdEl) {
            const permId = permIdEl.getAttribute('data-thread-perm-id');
            if (permId && permId.trim()) return { permthid: permId.trim() };
          }

          // Check for legacy thread ID attribute (e.g. [data-legacy-thread-id])
          const legacyEl = document.querySelector('[data-legacy-thread-id]');
          if (legacyEl) {
            const legacyId = legacyEl.getAttribute('data-legacy-thread-id');
            if (legacyId && legacyId.trim()) return { th: legacyId.trim() };
          }

          return null;
        })()
      `);

      if (domAffordance) {
        if (domAffordance.permthid) {
          return `https://mail.google.com/mail/u/${uIndex}/?view=pt&search=all&permthid=${encodeURIComponent(domAffordance.permthid)}`;
        }
        if (domAffordance.th) {
          return `https://mail.google.com/mail/u/${uIndex}/?view=pt&search=all&th=${encodeURIComponent(domAffordance.th)}`;
        }
        if (domAffordance.rawUrl) {
          return domAffordance.rawUrl.replace(/\/u\/\d+\//, `/u/${uIndex}/`);
        }
      }
    } catch {
      // DOM execution may fail or be unavailable; fall back to URL analysis
    }

    // 2. Fall back to URL query parameters or hash if DOM inspection did not yield an identifier
    try {
      const urlObj = new URL(currentUrl);
      if (urlObj.searchParams.has('permthid')) {
        return `https://mail.google.com/mail/u/${uIndex}/?view=pt&search=all&permthid=${encodeURIComponent(urlObj.searchParams.get('permthid')!)}`;
      }
      if (urlObj.searchParams.has('th')) {
        return `https://mail.google.com/mail/u/${uIndex}/?view=pt&search=all&th=${encodeURIComponent(urlObj.searchParams.get('th')!)}`;
      }

      const hash = urlObj.hash;
      const cleanHash = hash.replace(/^#/, '').split('?')[0];
      const parts = cleanHash.split('/');
      const lastPart = parts[parts.length - 1];

      // A permalink reference goes back into the print link as `permthid`, which is the
      // form Gmail's own print affordance carries. Only the legacy hex id can be a `th=`.
      if (isThreadReference(cleanHash)) {
        return `https://mail.google.com/mail/u/${uIndex}/?view=pt&search=all&permthid=${encodeURIComponent(cleanHash)}`;
      }
      if (isThreadReference(lastPart)) {
        return `https://mail.google.com/mail/u/${uIndex}/?view=pt&search=all&permthid=${encodeURIComponent(lastPart)}`;
      }

      // Legacy hex thread ID in route format: #inbox/1800000000000001, #all/1800000000000001
      // Only hex IDs (>=12 hex characters) can be used as th=. Modern FMfcgz... conversation IDs
      // require permthid from the DOM and will cause "conversation deleted" if passed to th=.
      if (lastPart && /^[0-9a-fA-F]{12,}$/.test(lastPart)) {
        return `https://mail.google.com/mail/u/${uIndex}/?view=pt&search=all&th=${encodeURIComponent(lastPart)}`;
      }
    } catch {
      // Ignore
    }

    return null;
  }

  public async createPrintWindow(
    printUrl: string,
    accountId?: AccountId,
  ): Promise<BrowserWindow | null> {
    const targetAccountId = this.resolveActionAccountId(accountId);
    if (!targetAccountId) return null;
    const account = this.accounts.find((a) => a.id === targetAccountId);
    if (!account) return null;

    const printWin = new BrowserWindow({
      show: false,
      width: 1024,
      height: 768,
      webPreferences: {
        preload: this.preloadPath,
        partition: account.partition,
        contextIsolation: false,
        nodeIntegration: false,
        sandbox: false,
      },
    });

    try {
      await printWin.loadURL(printUrl);

      // Wait for page load and idle signal rather than a blind arbitrary timeout
      await printWin.webContents.executeJavaScript(`
        new Promise((resolve) => {
          const onIdle = () => {
            if (window.requestIdleCallback) {
              window.requestIdleCallback(() => resolve(true), { timeout: 1000 });
            } else {
              setTimeout(() => resolve(true), 100);
            }
          };

          if (document.readyState === 'complete') {
            onIdle();
          } else {
            window.addEventListener('load', () => onIdle(), { once: true });
            setTimeout(() => resolve(true), 1500);
          }
        });
      `);

      // Validate that the print view landed on authentic thread content
      const loadedUrl = printWin.webContents.getURL();
      if (
        loadedUrl.includes('accounts.google.com') ||
        loadedUrl.includes('ServiceLogin') ||
        loadedUrl.includes('InteractiveLogin') ||
        loadedUrl.includes('signin')
      ) {
        printWin.destroy();
        return null;
      }

      const title =
        typeof printWin.webContents.getTitle === 'function' ? printWin.webContents.getTitle() : '';
      if (
        /conversation deleted|conversation has been deleted|sign in|google accounts|error/i.test(
          title,
        )
      ) {
        printWin.destroy();
        return null;
      }

      const isInvalid = await printWin.webContents.executeJavaScript(`
        (() => {
          const title = document.title || '';
          if (/conversation deleted|conversation has been deleted/i.test(title)) {
            return true;
          }
          const text = document.body ? (document.body.innerText || document.body.textContent || '') : '';
          if (/the conversation (?:requested )?has been deleted/i.test(text)) {
            return true;
          }
          if (document.querySelector('form[action*="ServiceLogin"], input[type="password"]')) {
            return true;
          }
          return false;
        })()
      `);

      if (isInvalid) {
        printWin.destroy();
        return null;
      }

      return printWin;
    } catch {
      printWin.destroy();
      return null;
    }
  }

  public async printUrl(url: string, accountId?: AccountId): Promise<boolean> {
    const printWin = await this.createPrintWindow(url, accountId);
    if (printWin) {
      printWin.webContents.print({ silent: false, printBackground: true }, () => {
        printWin.destroy();
      });
      return true;
    }
    return false;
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

  public async printActiveView(): Promise<void> {
    const view = this.getActiveWebContentsView();
    if (!viewIsAlive(view)) {
      this.showNoEmailSelectedDialog();
      return;
    }

    const isOpen = await this.isThreadOpen();
    if (!isOpen) {
      this.showNoEmailSelectedDialog();
      return;
    }

    const printUrl = await this.getAuthenticPrintUrl();
    if (printUrl) {
      const printed = await this.printUrl(printUrl);
      if (printed) return;
    }

    view.webContents.print({ silent: false, printBackground: true }, () => {});
  }

  public async exportActiveThreadToPdf(): Promise<void> {
    const view = this.getActiveWebContentsView();
    if (!viewIsAlive(view)) {
      this.showNoEmailSelectedDialog();
      return;
    }

    const isOpen = await this.isThreadOpen();
    if (!isOpen) {
      this.showNoEmailSelectedDialog();
      return;
    }

    const subject = await this.getThreadSubject();
    const sanitized =
      subject
        .replace(/[/\\?%*:|"<>]/g, '-')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 100) || 'Email';

    const { canceled, filePath } = await dialog.showSaveDialog(
      this.mainWindow as unknown as BrowserWindow,
      {
        title: uiString('dialog.exportPdf.title'),
        defaultPath: `${sanitized}.pdf`,
        filters: [{ name: uiString('dialog.exportPdf.filterName'), extensions: ['pdf'] }],
      },
    );
    if (canceled || !filePath) return;

    const printUrl = await this.getAuthenticPrintUrl();
    if (printUrl) {
      const printWin = await this.createPrintWindow(printUrl);
      if (printWin) {
        try {
          const pdfBuffer = await printWin.webContents.printToPDF({ printBackground: true });
          await fs.promises.writeFile(filePath, pdfBuffer);
          return;
        } finally {
          printWin.destroy();
        }
      }
    }

    const pdfBuffer = await view.webContents.printToPDF({ printBackground: true });
    await fs.promises.writeFile(filePath, pdfBuffer);
  }

  public async shareActiveThreadAsPdf(): Promise<void> {
    const view = this.getActiveWebContentsView();
    if (!viewIsAlive(view)) {
      this.showNoEmailSelectedDialog();
      return;
    }

    const isOpen = await this.isThreadOpen();
    if (!isOpen) {
      this.showNoEmailSelectedDialog();
      return;
    }

    const subject = await this.getThreadSubject();
    const sanitized =
      subject
        .replace(/[/\\?%*:|"<>]/g, '-')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 100) || 'Email';

    let pdfBuffer: Buffer;
    const printUrl = await this.getAuthenticPrintUrl();
    if (printUrl) {
      const printWin = await this.createPrintWindow(printUrl);
      if (printWin) {
        try {
          pdfBuffer = await printWin.webContents.printToPDF({ printBackground: true });
        } finally {
          printWin.destroy();
        }
      } else {
        pdfBuffer = await view.webContents.printToPDF({ printBackground: true });
      }
    } else {
      pdfBuffer = await view.webContents.printToPDF({ printBackground: true });
    }

    // Removed once the sharing service has finished reading it. Deleting any sooner
    // would pull the file out from under a service still uploading it.
    const tempDir = createShareTempDir();
    const tempFilePath = await writeIntoShareTempDir(tempDir, `${sanitized}.pdf`, pdfBuffer);
    showNativeSharingPicker(this.mainWindow, [tempFilePath], () => removeShareTempDir(tempDir));
  }

  public async shareActiveThreadLink(): Promise<void> {
    const view = this.getActiveWebContentsView();
    if (!viewIsAlive(view)) {
      this.showNoEmailSelectedDialog();
      return;
    }

    const isOpen = await this.isThreadOpen();
    if (!isOpen) {
      this.showNoEmailSelectedDialog();
      return;
    }

    const url = (await this.getShareableThreadLink()) || view.webContents.getURL();
    showNativeSharingPicker(this.mainWindow, [url]);
  }

  public async copyActiveThreadLink(): Promise<void> {
    const view = this.getActiveWebContentsView();
    if (!viewIsAlive(view)) {
      this.showNoEmailSelectedDialog();
      return;
    }

    const isOpen = await this.isThreadOpen();
    if (!isOpen) {
      this.showNoEmailSelectedDialog();
      return;
    }

    const url = (await this.getShareableThreadLink()) || view.webContents.getURL();
    clipboard.writeText(url);
  }

  /** Puts the `magimail://` link on the clipboard, for a shortcut, a script or a bookmark. */
  public async copyActiveThreadAppLink(): Promise<void> {
    const link = await this.getThreadAppLink();
    if (!link) {
      this.showNoEmailSelectedDialog();
      return;
    }
    clipboard.writeText(link);
  }

  /** Puts the thread's https address on the clipboard, for a recipient without the app. */
  public copyActiveThreadWebLink(): void {
    const url = this.getWebThreadLink();
    if (!url) {
      this.showNoEmailSelectedDialog();
      return;
    }
    clipboard.writeText(url);
  }
}
