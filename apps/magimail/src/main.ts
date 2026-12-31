import {
  app,
  BaseWindow,
  dialog,
  ipcMain,
  Menu,
  net,
  powerMonitor,
  session,
  shell,
  type Rectangle,
} from 'electron';
import * as path from 'node:path';
import * as fs from 'node:fs';
import {
  prereleaseBuildExpiredMessage,
  calculateAggregateBadge,
  calculateAggregateUnread,
  findAccountByIdOrEmail,
  parseAccountId,
  configureSecretFiles,
  createMainWindowOptions,
  DEFAULT_CLEAN_USER_AGENT,
  FindInPageController,
  getGoogleSurfaceColor,
  isPrereleaseBuildExpired,
  isDemoMode,
  isDomActionsForced,
  openWindowForAction,
  resolveUserDataPath,
  WEBSITE_URL,
  deepLinkFailureReport,
  showDeepLinkFailureDialog,
  type AccountConfig,
  type WindowActionTarget,
  viewIsAlive,
  WindowRebuilder,
  type AccountId,
} from '@magic-apps/core';
import { IPC_CHANNELS } from './constants.js';
import {
  createLogger,
  describeWindow,
  initLogging,
  installCrashHandlers,
  logDirectory,
  logDisplayEnvironment,
  logStartupBanner,
  redactUrl,
} from '@magic-apps/core/logger';
import { buildAppMenu } from './menu.js';
import { setUiLocale, uiString, uiStringTemplate } from './strings.js';
import {
  AccountsManager,
  asThreadAction,
  clearAccountSession,
  TRIAGE_ACTIONS,
} from './accounts-manager.js';
import {
  updateDockBadge,
  refreshDockBadge,
  setDockSettingsStore,
  type ArrivalBadgeState,
} from './dock.js';
import {
  closeNativeLog,
  localCacheKey,
  pushSettings,
  setSettingsEventHandler,
} from './native-addon.js';
import {
  GOOGLE_GMAIL_PROTOCOL,
  MAGIMAIL_PROTOCOL,
  accountIdFromLink,
  composePopoutPlan,
  DEEP_LINK_FAILURE_KEYS,
  incomingLink,
  initialThreadFromLink,
  isAllowedGmailNavigationUrl,
  isIncomingLinkArg,
  parsePopout,
} from './protocol-links.js';
import { type ThreadActionOutcome, type TriageAction } from './thread-actions/index.js';

// Replaced by tsup at build time with the Unix milliseconds the bundle was
// compiled at; see `prerelease-build-expiry.ts` in @magic-apps/core.
declare const __BUILD_TIMESTAMP__: number;

// 1. Ensure stable userData path across dev and production, with support for custom profiles/flags
app.name = 'Magimail';
if (isDemoMode()) {
  // A demo is its own app identity, not just its own userData. Chromium names the
  // keychain item that wraps cookie encryption after the app, so without this a demo
  // shares `Magimail Safe Storage` with the real install. An unpackaged build whose
  // signature that item does not trust can then invalidate the key for every profile at
  // once, demo included. The log directory is pinned back to the real one, so the
  // debugging skills keep reading a single `main.log`.
  const logsPath = app.getPath('logs');
  app.name = 'Magimail-demo';
  app.setPath('logs', logsPath);
}
try {
  const userData = resolveUserDataPath({
    appName: 'Magimail',
    appDataPath: app.getPath('appData'),
  });
  app.setPath('userData', userData);
} catch {
  // Ignore if already set
}
const debugPortArg = process.argv.find(
  (a) => a.startsWith('--debug-port=') || a === '--debug-port',
);
let debugPort: string | null = null;
if (debugPortArg) {
  debugPort = debugPortArg.includes('=') ? debugPortArg.split('=')[1] : '9222';
  app.commandLine.appendSwitch('remote-debugging-port', debugPort);
}

// Before anything that can throw: an unhandled error raised earlier than this
// still reaches stderr, but not the file a user can attach to a report.
initLogging({ isPackaged: app.isPackaged });
logStartupBanner('Magimail', app.getVersion());
installCrashHandlers({
  describeRenderer: (id) => accountsManager?.getAccountIdForWebContentsId(id),
  window: () => mainWindow,
  hiddenReason: () => (app.isHidden() ? 'user' : 'system'),
});
const log = createLogger('Main');

/** Parses an account id from a UI or link boundary and warns without including payload values. */
function parseAccountOrLog(value: unknown, context: string): AccountId | undefined {
  const accountId = parseAccountId(value);
  if (!accountId) log.warn(`Ignoring ${context}: no valid account id`);
  return accountId;
}

/** Reads an optional link account parameter, returning undefined only when it was absent. */
function linkAccountId(url: URL): AccountId | undefined {
  const raw = url.searchParams.get('account');
  if (raw === null) return undefined;
  const accountId = parseAccountId(raw);
  if (!accountId) {
    log.warn(`Ignoring an invalid account parameter on a ${url.hostname || 'magimail'} link`);
  }
  return accountId;
}

/**
 * Refuse to start a packaged pre-release bundle that has outlived its 90-day
 * window, before a window or session exists. Returns true when the app
 * is on its way out and the caller must stop the launch.
 */
async function enforcePrereleaseBuildExpiry(): Promise<boolean> {
  const builtAt = __BUILD_TIMESTAMP__;
  if (
    !isPrereleaseBuildExpired({
      builtAt,
      now: Date.now(),
      version: app.getVersion(),
      isPackaged: app.isPackaged,
    })
  ) {
    return false;
  }
  const detail = prereleaseBuildExpiredMessage({ builtAt, version: app.getVersion() }, uiString);
  log.warn(detail);
  await dialog.showMessageBox({
    type: 'warning',
    title: uiString('dialog.expired.title'),
    message: uiString('dialog.expired.message'),
    detail,
    buttons: [uiString('dialog.quit')],
    defaultId: 0,
    noLink: true,
  });
  app.quit();
  return true;
}

// Before the first cache file is read: settings.json, the poller state and the
// theme and default-client preferences are all encrypted under a keychain key
// on a packaged build.
configureSecretFiles({
  isPackaged: app.isPackaged,
  fetchKey: localCacheKey,
  logger: createLogger('SecretFile'),
});

if (debugPort) {
  // Printed rather than left implicit: attaching means finding the page target,
  // and the endpoint is the one thing a debugger client needs to be told.
  log.info(`Remote debugging on http://127.0.0.1:${debugPort} (targets at /json/list)`);
}

if (isDomActionsForced()) {
  // Named so a captured log says which driver the run used, not only what it did.
  log.warn('--force-dom-actions: direct writes disabled; actions drive the Gmail DOM');
}

import { initCssOverride, watchCssOverride } from './css-override.js';
import { handleMailtoUrl, pickAccount } from './mailto-handler.js';
import { setComposeSettingsStore } from './compose.js';
import { setLinksSettingsStore } from './links.js';
import { AccountStore, type AccountChange } from './account-store.js';
import {
  focusedAccounts as selectFocusedAccounts,
  handleAccountStoreChange as applyAccountStoreChange,
  handleFocusFilterChange,
  publishAttentionSurfaces,
  publishDockBadge,
  publishTray,
  refreshAccountSurfaces as refreshAccountSurfacesFrom,
  type AccountSurfacesContext,
} from './account-surfaces.js';
import { accountMenuAccounts, switchToMenuAccount } from './account-menu.js';
import { MailboxSources, withStoredUnreadCounts } from './mailbox/index.js';
import { loadAccounts } from './account-store.js';
import { chooseComposeAccount, setAccountPickerSettingsStore } from './account-picker.js';
import { handleShareUrl } from './share-handler.js';

import { ThemeManager } from './theme-manager.js';
import { DefaultClientManager, setDefaultClientManager } from './default-client.js';
import { openSettingsWindow, pushDefaultReaderState, pushFocusFilterState } from './settings.js';
import { buildWidgetCache, writeWidgetCache } from './widget-cache.js';
import { syncExtensionLogs } from './extension-logs.js';
import { handleCollectDiagnostics } from './diagnostics.js';
import { sweepAbandonedShareStaging } from './share-staging.js';
import { loadSettings, saveSetting } from './settings-store.js';
import { applyLaunchAtLogin, reconcileLaunchAtLogin } from './login-item.js';
import type { MailboxPollEvent } from './mailbox/types.js';
import { prepareNotifications } from '@magic-apps/core/notifications';
import {
  dispatchNotifications,
  setNotificationClickHandler,
  setNotificationActionHandler,
  setNotificationSettingsStore,
  setVerificationCodeFallback,
} from './notification-manager.js';
import {
  MenuBarManager,
  type MenuBarSettings,
  type TrayEventHandlerDeps,
} from './menubar-manager.js';
import { RECENT_TRAY_MESSAGES, type TrayMessageItem } from './tray-payload.js';
import {
  detachNativeToolbar,
  onNativeToolbarAction,
  runToolbarCustomization,
} from './native-toolbar.js';
import { appGroupContainerPath, reloadNativeWidgets } from './native-widgets.js';
import { canRemoveAllAppData, removeAllAppDataAndQuit } from './remove-all-data.js';
import {
  getActiveFocusFilter,
  onFocusFilterChanged,
  startFocusFilterWatcher,
} from './focus-filter-manager.js';
import {
  openQuickCompose,
  releaseQuickComposeShortcut,
  setQuickComposeShortcut,
} from './quick-compose.js';

let mainWindow: BaseWindow | null = null;

/** The app-lifetime owner of the menu bar status item. */
let menuBarManager: MenuBarManager | null = null;

const menuBarSettings: MenuBarSettings = { loadSettings };
let findInPageController: FindInPageController | null = null;
let isQuitting = false;
/**
 * The window rebuild both apps share. It reads the handles below rather than capturing
 * them, so it survives a window being replaced.
 */
const windowRebuilder = new WindowRebuilder<AccountsManager>({
  window: () => mainWindow,
  manager: () => accountsManager,
  accountId: (manager) => manager.getActiveAccountId(),
  quitting: () => isQuitting,
  build: (accountId, bounds) => {
    mainWindow = createMainWindow(accountId, { bounds });
  },
  log,
});
/**
 * Whether the launch pass has finished building the window, the tray and the pollers.
 *
 * A protocol URL that arrives before it is queued (`pendingMailtoUrl`) and replayed by
 * that pass; one that arrives after it is dispatched straight away, building a window if
 * the last one was closed. Without the flag the second case would be queued too and never
 * replayed — the pass it was waiting for has already run.
 */
let initialised = false;
let accountsManager: AccountsManager | null = null;
let accountStore: AccountStore | null = null;
/** The process-lifetime owner of the mailbox sources; windows only supply views. */
let mailboxSources: MailboxSources | null = null;
let themeManager: ThemeManager | null = null;
let defaultClientManager: DefaultClientManager | null = null;
let pendingMailtoUrl: string | null = null;
let pendingInitialThread: { threadId: string; url: string } | undefined;
/**
 * Accounts whose Atom feed a Workspace administrator is refusing.
 *
 * Kept here rather than on `AccountConfig`: it describes this launch's last read, like
 * the offline flag, and a restart re-learns it on the first poll. It is not `needsAuth`,
 * because no credential the user can enter lifts an administrator's block.
 */
const restrictedAccounts = new Set<AccountId>();
const lastLoggedPollApplied = new Map<AccountId, number | undefined>();

/**
 * The account store, owned by main for the life of the process.
 *
 * Created lazily so an early link reader still finds one, and always before the first
 * window. Surfaces that outlive the window read this rather than `accountsManager`.
 */
function getAccountStore(): AccountStore {
  accountStore ??= new AccountStore(withStoredUnreadCounts(loadAccounts()));
  return accountStore;
}

/**
 * The mailbox sources, which the launch pass builds before anything publishes a surface.
 *
 * The surface hooks read them through here rather than tolerating their absence: a
 * publish that outran its owner would draw a tray, widget snapshot or badge missing the
 * accounts whose counts had not been reported yet, so it fails where it is written. Each
 * hook resolves the owner itself, before it starts any work of its own, so the widget
 * cache read is handed the owner rather than looking for it inside its promise: a throw
 * there would be an unhandled rejection, and a check in its per-account loop would not
 * run at all for an empty account list.
 */
function getMailboxSources(): MailboxSources {
  if (!mailboxSources) throw new Error('Surface published before the mailbox sources were built');
  return mailboxSources;
}

/** The accounts the active Focus Filter includes, whether or not a window exists. */
function focusedAccounts(): AccountConfig[] {
  return selectFocusedAccounts(getAccountStore(), accountsManager);
}

/** Magimail's window handles, for the shared action policy. */
const windowActionTarget: WindowActionTarget<AccountsManager> = {
  getWindow: () => mainWindow,
  createWindow: (accountId, options) => {
    mainWindow = createMainWindow(accountId, options);
  },
  focusApp: () => app.focus({ steal: true }),
  getManager: () => accountsManager,
};

/**
 * Snapshot accounts and recent threads for the WidgetKit extension.
 *
 * Messages come from Gmail's local IndexedDB cache rather than the Atom
 * feed's synthetic hoarding list, so the widget sees accurate read/unread
 * state and real categories for every account that has a live renderer. A
 * read that could not run (`null`) falls back to the last good list for that
 * account, and an account that has never answered contributes nothing rather
 * than blanking the snapshot.
 */
const lastWidgetMessages = new Map<AccountId, TrayMessageItem[]>();

async function refreshWidgetCache(
  sources: MailboxSources,
  accounts: AccountConfig[],
  totalUnread: number,
): Promise<void> {
  const messagesByAccount = new Map<AccountId, TrayMessageItem[]>();
  for (const account of accounts) {
    const source = sources.getMailboxSource(account.id);
    const messages = source ? await source.getRecentMessages(5) : null;
    if (messages && messages.length > 0) {
      lastWidgetMessages.set(account.id, messages);
    }
    messagesByAccount.set(account.id, messages ?? lastWidgetMessages.get(account.id) ?? []);
  }
  const wrote = writeWidgetCache(
    buildWidgetCache(accounts, totalUnread, messagesByAccount),
    appGroupContainerPath,
  );
  if (wrote) reloadNativeWidgets();
}

/**
 * The collaborators a tray event acts through.
 *
 * `getMenuBarManager` hands this to the manager, so the handler it runs holds no state of
 * its own.
 */
function trayEventDeps(): TrayEventHandlerDeps {
  return {
    getMainWindow: () => mainWindow,
    getAccountsManager: () => accountsManager,
    ensureWindow: (accountId, options) =>
      void openWindowForAction(windowActionTarget, accountId, options),
    routeThreadAction: (accountId, threadId, action) =>
      routeThreadAction(accountId, threadId, action),
    composeWithoutAccount: () => composeWithoutAccount(),
    requestImmediatePoll: (accountId) => {
      if (accountId) {
        void mailboxSources?.getMailboxSource(accountId)?.handleMailboxChangeHint();
      } else {
        for (const source of mailboxSources?.getMailboxSources().values() ?? []) {
          void source.handleMailboxChangeHint();
        }
      }
    },
    pollAllNow: () => {
      void accountsManager?.pressGmailRefreshControl();
      const sources = mailboxSources?.getMailboxSources();
      return Promise.allSettled(
        [...(sources?.values() ?? [])].map((source) => source.refresh()),
      ).then(() => {
        for (const accountId of sources?.keys() ?? []) {
          sendTrayMessages(accountId);
        }
        void refreshVerificationCode();
      });
    },
    sendMessages: (accountId) => {
      void sendTrayMessages(accountId);
      void refreshVerificationCode();
    },
    openSettings: () => {
      // The settings pane is fed from the accounts, so a window is built for it when there
      // is none. In the background: opening Preferences does not ask to see the mail window.
      if (!accountsManager) openWindowForAction(windowActionTarget, undefined, { show: false });
      openSettingsWindow(undefined, getAccountStore().list());
    },
    quitApp: () => app.quit(),
  };
}

/**
 * The app-lifetime menu bar manager, created on first use.
 *
 * Built lazily so a surface that publishes before the launch pass has finished, or with no
 * window open, reaches the one status item the app has.
 */
function getMenuBarManager(): MenuBarManager {
  menuBarManager ??= new MenuBarManager(menuBarSettings, trayEventDeps());
  return menuBarManager;
}

function handleUnreadChanged(accounts: AccountConfig[], totalUnread: number): void {
  // The tray, the widget cache and the dock badge are written together, from one owner,
  // whichever of the manager or the mailbox sources reported the new total.
  publishAttentionSurfaces(accountSurfacesContext(), accounts, totalUnread);
  void refreshVerificationCode();
}

/** Arrival counts reach only the dock badge, so its reads skip the widget cache. */
function handleArrivalsChanged(arrivals: ArrivalBadgeState): void {
  publishDockBadge(accountSurfacesContext(), arrivals);
}

function handlePollResult(result: MailboxPollEvent): void {
  if (result.status === 'auth_required') {
    restrictedAccounts.delete(result.accountId);
    mailboxSources?.setAccountAuthRequired(result.accountId, true);
    const accounts = focusedAccounts();
    publishTray(accountSurfacesContext(), accounts, calculateAggregateUnread(accounts));
    return;
  }
  // A tenant policy refusal is neither the network nor a sign-in the user can perform,
  // so it gets its own tray state and clears any stale sign-in flag.
  if (result.status === 'restricted') {
    restrictedAccounts.add(result.accountId);
    mailboxSources?.setAccountAuthRequired(result.accountId, false);
    const accounts = focusedAccounts();
    publishTray(accountSurfacesContext(), accounts, calculateAggregateUnread(accounts));
    return;
  }
  // A failed poll is the only offline signal once every view is suspended --
  // the renderer's `offline` event needs a live renderer to fire.
  if (result.status === 'network_error') {
    const accounts = focusedAccounts();
    publishTray(accountSurfacesContext(), accounts, calculateAggregateUnread(accounts), {
      isOffline: !net.isOnline(),
    });
    return;
  }

  // The account's MailboxSource has already applied the ledger's count. This
  // refreshes the surfaces that also show arrivals and message lists. It runs
  // with no main window too, so background polls keep the tray and widgets current.
  // The count belongs on the line. A poll that answers without one cannot be
  // matched against the cache read or the tray update by anything reading the
  // log, and it is the number every regression here has been measured against.
  // It is the ledger's applied total rather than the feed's, because that is
  // what the surfaces show.
  const applied = mailboxSources?.getMailboxSource(result.accountId)?.getUnreadCounts().total;
  const pollMsg = `(AtomPoller) Poll ok for ${result.accountId}: applied=${applied ?? 'unknown'}`;
  if (
    !lastLoggedPollApplied.has(result.accountId) ||
    lastLoggedPollApplied.get(result.accountId) !== applied
  ) {
    lastLoggedPollApplied.set(result.accountId, applied);
    log.info(pollMsg);
  } else {
    log.debug?.(pollMsg);
  }
  restrictedAccounts.delete(result.accountId);

  // Menu bar and widgets show only what the Focus Filter includes -- their
  // job is to pull attention, which is the thing a filter is suppressing.
  const accounts = focusedAccounts();
  const totalUnread = calculateAggregateUnread(accounts);
  publishAttentionSurfaces(accountSurfacesContext(), accounts, totalUnread, {
    isOffline: !net.isOnline(),
  });

  // Dispatch native notifications for new messages
  if (result.newMessages.length > 0) {
    dispatchNotifications(result.accountId, result.newMessages);
  }
  void refreshVerificationCode();
}

/**
 * Push one account's recent threads to the popover.
 */
async function sendTrayMessages(accountId: AccountId): Promise<void> {
  const source = mailboxSources?.getMailboxSource(accountId);
  if (!source) return;
  const messages = await source.getRecentMessages(RECENT_TRAY_MESSAGES);
  getMenuBarManager().pushTrayMessages(accountId, messages);
}

async function refreshVerificationCode(): Promise<void> {
  const settings = loadSettings();
  if (!settings.menuBarVerificationCodes) {
    getMenuBarManager().updateVerificationCode(null);
    return;
  }
  const maxAgeMs = (settings.verificationCodeDurationMinutes || 15) * 60 * 1000;
  const latest = await mailboxSources?.getLatestVerificationCode(maxAgeMs);
  getMenuBarManager().updateVerificationCode(latest ?? null);
}

function updateApplicationMenu(preloadPath: string, isThreadSelected?: boolean): void {
  const currentTheme = themeManager?.getTheme() || 'system';
  const accounts = getAccountStore().list();
  const accountMenu = accountMenuAccounts(accounts, accountsManager?.getActiveAccountId());
  const threadOpen = isThreadSelected ?? accountsManager?.isThreadOpenSync() ?? false;

  // Left off the menu entirely -- rather than disabled -- on a run that is not the
  // installed app: the item removes the install's own files, and a `--profile` or
  // demo run would be deleting another profile's accounts.
  const onRemoveAllData = canRemoveAllAppData() ? () => void removeAllAppDataAndQuit() : undefined;

  const menu = buildAppMenu({
    ...accountMenu,
    onNewMessage: () => {
      void composeFromMainWindow();
    },
    onNewPopoutCompose: () => {
      void composeFromMainWindow({ popout: true });
    },
    onGoBack: () => {
      accountsManager?.goBack();
    },
    onGoForward: () => {
      accountsManager?.goForward();
    },
    canGoBack: accountsManager?.canGoBack() ?? false,
    canGoForward: accountsManager?.canGoForward() ?? false,
    onSwitchAccount: (index: number) => {
      switchToMenuAccount(accounts, index, accountsManager, (accountId) =>
        openWindowForAction(windowActionTarget, accountId),
      );
    },
    onReloadActive: () => {
      reloadMailbox();
    },
    onFindInPage: () => {
      findInPageController?.show();
    },
    onFindNext: () => {
      findInPageController?.findNext();
    },
    onFindPrevious: () => {
      findInPageController?.findPrevious();
    },
    onSearchMailbox: () => {
      accountsManager?.focusSearchInActiveView();
    },
    onSearch: () => {
      accountsManager?.focusSearchInActiveView();
    },
    onPrint: () => {
      accountsManager?.printActiveView();
    },
    onExportPdf: () => {
      accountsManager?.exportActiveThreadToPdf();
    },
    onCopyLink: () => {
      accountsManager?.copyActiveThreadLink();
    },
    onShareLink: () => {
      accountsManager?.shareActiveThreadLink();
    },
    onSharePdf: () => {
      accountsManager?.shareActiveThreadAsPdf();
    },
    onCopyWebLink: () => {
      accountsManager?.copyActiveThreadWebLink();
    },
    onCopyAppLink: () => {
      void accountsManager?.copyActiveThreadAppLink();
    },
    isMessageSelected: threadOpen,
    currentTheme,
    onSetTheme: (theme) => {
      themeManager?.setTheme(theme);
      updateApplicationMenu(preloadPath);
    },
    onSetAsDefaultEmailReader: () => {
      defaultClientManager?.promptSetAsDefault(mainWindow);
    },
    onOpenSettings: () => {
      openSettingsWindow(undefined, getAccountStore().list());
    },
    onCustomizeToolbar: () => {
      runToolbarCustomization();
    },
    onRemoveAllData,
    onCollectDiagnostics: () => {
      void handleCollectDiagnostics(
        mainWindow,
        accountsManager,
        getAccountStore().list(),
        mailboxSources?.getMailboxSources().size ?? 0,
        getMenuBarManager().isTrayCreated(),
      );
    },
    onRevealLogs: () => {
      const dir = logDirectory();
      // The directory exists only once something has been written to it, and on
      // a first run that may not have happened yet.
      fs.mkdirSync(dir, { recursive: true });
      syncExtensionLogs(dir);
      shell.openPath(dir).then((err) => {
        if (err) log.error('Could not open the log folder:', err);
      });
    },
  });
  Menu.setApplicationMenu(menu);
}

// Register the app's own deep-link scheme. Without `magimail://`, every widget tap,
// notification click and Share extension hand-off stops working at once, and the report is
// "the widget does nothing". Nothing else claims the scheme, so it needs no prompt.
//
// `googlegmail:` is Gmail's own scheme, and the only form that opens its iOS app, so it is
// what a link shared from a phone carries. Claiming it is what makes that link land here
// rather than nowhere.
//
// `mailto:` is the opposite case: Mail holds it, so taking it is the user's decision and
// `default-client.ts` asks for it.
for (const scheme of [MAGIMAIL_PROTOCOL, GOOGLE_GMAIL_PROTOCOL]) {
  try {
    if (!app.isDefaultProtocolClient(scheme) && !app.setAsDefaultProtocolClient(scheme)) {
      log.error(`macOS refused the ${scheme}: claim; links on that scheme will not reach us`);
    }
  } catch (err) {
    log.error(`Could not register the ${scheme}: protocol handler:`, err);
  }
}

/**
 * Compose from the main window, where the active account is on screen. The one
 * place `composeAccountPicker` decides whether to ask; on `active`, its default,
 * this goes straight into the account the user is looking at.
 */
async function composeFromMainWindow({ popout = false } = {}): Promise<void> {
  if (!accountsManager) return;

  const account = await chooseComposeAccount(accountsManager, {
    parentWindow: mainWindow,
    fromMainWindow: true,
  });
  if (!account) return;

  if (account.id !== accountsManager.getActiveAccountId()) {
    accountsManager.switchAccount(account.id);
  }
  if (popout) {
    // The id, not the active account: `switchAccount` defers behind a thread open, and then
    // the active account is not the one chosen here.
    await accountsManager.triggerComposePopout(undefined, account.id);
  } else {
    await accountsManager.triggerMailAction('compose', account.id);
  }
}

/**
 * Compose from a surface that named no account — the Recents widget's compose
 * button, or the menu bar popover with its filter on "All". Neither has an
 * account on screen, so both ask.
 */
async function composeWithoutAccount(fields?: string, popout = false): Promise<void> {
  if (!accountsManager) return;
  const picked = await pickAccount(
    accountsManager,
    mainWindow,
    uiString('dialog.composeAccount.detail'),
  );
  if (!picked) return;
  if (popout) {
    await accountsManager.triggerComposePopout(fields, picked);
    return;
  }
  // In-window compose drives the account's own view, so it needs the account that was picked
  // rather than whichever one is active.
  await accountsManager.triggerMailAction('compose', picked);
}

/** Holds or releases the ⌥⌘C global shortcut to match the current setting. */
function syncQuickComposeShortcut(): void {
  setQuickComposeShortcut(loadSettings().quickComposeHotkey, () => {
    // The hotkey works with no window behind it and outlives one, so the manager it composes
    // through is built when it is missing. Hidden: the compose window is what the user asked to
    // see, and the mail window should not appear behind it.
    if (!accountsManager) openWindowForAction(windowActionTarget, undefined, { show: false });
    void openQuickCompose({
      accountsManager,
      preloadPath: getPreloadPath(),
      themeManager,
    });
  });
}

/**
 * The triage a `magimail://thread/` link names, or undefined for any other link.
 *
 * Read before anything is built, because whether the link is triage decides whether a window is
 * needed at all: triage takes the direct write first, and every other link asks to be looked at. A
 * link that names no account cannot be resolved without the manager the window owns, so it is left
 * to the window path rather than guessed at.
 */
function threadTriageFromLink(
  url: string,
): { accountId: AccountId; threadId: string; action: TriageAction } | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'magimail:' || parsed.hostname !== 'thread') return undefined;

    const action = asThreadAction(parsed.searchParams.get('action') ?? 'open');
    if (!action || action === 'open') return undefined;

    const threadId = parsed.pathname.replace(/^\//, '');
    const rawAccount = parsed.searchParams.get('account');
    const namedAccount = rawAccount === null ? undefined : linkAccountId(parsed);
    if (rawAccount !== null && !namedAccount) return undefined;
    const accountId = namedAccount ?? accountsManager?.getActiveAccountId();
    if (!threadId || !accountId) return undefined;

    return { accountId, threadId, action };
  } catch {
    return undefined;
  }
}

/** Gmail's own mailbox fragments, as the deep-link host that names each one. */
export const MAILBOX_ROUTES: Record<string, string> = {
  inbox: '#inbox',
  snoozed: '#snoozed',
  sent: '#sent',
  drafts: '#drafts',
  starred: '#starred',
  spam: '#spam',
  trash: '#trash',
  all: '#all',
  important: '#imp',
};

/** Every hostname `magimail://` answers. */
const LINK_ROUTES: ReadonlySet<string> = new Set([
  'open',
  'navigate',
  'label',
  'category',
  'search',
  'compose',
  'thread',
  ...Object.keys(MAILBOX_ROUTES),
]);

/**
 * The route a `magimail://` link names, or `undefined` when it names one this build does not
 * serve, or serves but cannot act on. A `mailto:` is answered before this and returns undefined.
 *
 */
export function servedLinkRoute(rawUrl: string): string | undefined {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== `${MAGIMAIL_PROTOCOL}:`) return undefined;
    if (!LINK_ROUTES.has(url.hostname)) return undefined;
    // A `thread`, `label` or `category` route whose path is empty names nothing to open, so it
    // is not a route here: the window is raised for a served route, and it must not come forward
    // for one that is going to be dropped.
    if (
      (url.hostname === 'thread' || url.hostname === 'label' || url.hostname === 'category') &&
      !url.pathname.replace(/^\//, '')
    ) {
      return undefined;
    }
    return url.hostname;
  } catch {
    return undefined;
  }
}

/**
 * Resolves an automated Google Calendar source link (`extsrc=cal` / `plid=...`), prompting
 * for the target account if ambiguous, and opens the originating conversation natively.
 */
async function handleCalendarSourceNavigation({
  targetUrl,
  targetAccountId,
  accountsManager,
  parentWindow,
}: {
  targetUrl: string;
  targetAccountId?: AccountId;
  accountsManager: AccountsManager;
  parentWindow: BaseWindow | null;
}): Promise<void> {
  let accountId: AccountId | undefined;
  if (targetAccountId) {
    const acc = findAccountByIdOrEmail(accountsManager.getAccounts(), targetAccountId);
    if (!acc) {
      log.warn(`Named account ${targetAccountId} is not configured; calendar source link dropped`);
      return;
    }
    accountId = acc.id;
  }
  if (!accountId) {
    const accounts = accountsManager.getAccounts();
    if (accounts.length > 1) {
      const picked = await chooseComposeAccount(accountsManager, {
        title: uiString('dialog.threadAccount.title'),
        message: uiString('dialog.threadAccount.message'),
        detail: uiString('dialog.threadAccount.detail'),
        parentWindow,
      });
      if (!picked) return;
      accountId = picked.id;
    } else {
      accountId = accountsManager.getActiveAccountId();
    }
  }
  if (!accountId) return;
  void accountsManager.resolveCalendarEventSource(accountId, targetUrl);
}

export async function dispatchProtocolUrl(
  rawUrl: string,
  manager: AccountsManager | null | undefined = accountsManager,
  win: BaseWindow | null = mainWindow,
): Promise<void> {
  // A link on Gmail's own scheme is read as the route that opens the same thing, so nothing
  // below has to know which scheme it arrived on.
  const url = incomingLink(rawUrl);

  // Composing needs the manager the window owns, so a window is built for a mailto: link.
  if (url.startsWith('mailto:')) {
    if (!manager) openWindowForAction(windowActionTarget, accountIdFromLink(url), { show: false });
    const activeManager = manager ?? accountsManager;
    if (!activeManager) return;
    handleMailtoUrl({ url, accountsManager: activeManager, mainWindow: win });
    return;
  }

  if (!url.startsWith(`${MAGIMAIL_PROTOCOL}://`)) return;

  // Before anything is raised: a route this build does not serve must not bring the app forward.
  if (!servedLinkRoute(url)) {
    log.warn(`Ignoring a magimail:// link with no route this build serves: ${redactUrl(url)}`);
    return;
  }

  // Extension actions (widgets, share sheet) trigger deep links — sync extension logs
  // so any newly recorded diagnostics are folded into ~/Library/Logs/Magimail/. Every
  // `magimail://` route is an extension action, a triage link included.
  syncExtensionLogs(logDirectory());

  // A triage link asks for something to happen, not to be looked at, so it takes the route a
  // banner button takes: the direct write first, and a background window only when that cannot
  // land. Nothing about it needs the manager, so none is built for it.
  const triage = threadTriageFromLink(url);
  if (triage) {
    void routeThreadAction(triage.accountId, triage.threadId, triage.action).then((outcome) => {
      if (outcome === 'failed') reportLinkFailure(url, triage.threadId, win);
    });
    return;
  }

  // Every other link asks to look at something, and resolving an account, composing through one or
  // opening a thread all need the manager the window owns, so a window is built for it.
  if (!manager) {
    pendingInitialThread = initialThreadFromLink(url);
    try {
      openWindowForAction(windowActionTarget, accountIdFromLink(url), { show: false });
    } finally {
      pendingInitialThread = undefined;
    }
  }
  const activeManager = manager ?? accountsManager;
  if (!activeManager) return;

  if (url.startsWith('magimail://share')) {
    handleShareUrl({ url, accountsManager: activeManager, mainWindow: win });
    return;
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch (err) {
    log.error('Failed to parse protocol URL:', redactUrl(url), err);
    return;
  }
  const rawAccount = parsed.searchParams.get('account');
  const targetAccountId = linkAccountId(parsed);
  if (rawAccount !== null && !targetAccountId) return;
  const popoutParam = parsed.searchParams.get('popout');
  const threadPopout = parsed.hostname === 'thread' ? parsePopout(popoutParam, false) : undefined;
  const composePopout = parsed.hostname === 'compose' ? parsePopout(popoutParam, false) : undefined;
  const popout = threadPopout ?? composePopout;
  if (popout && popoutParam !== null && !popout.recognised) {
    log.warn(`Ignoring unknown popout value on ${parsed.hostname}: ${popoutParam}`);
  }

  // A link that asks for a window of its own raises that window instead of this one. A compose
  // link carrying fields asks for one whatever `popout` says, so the decision is the route's own
  // rather than the flag's; asking the flag here would raise the main window behind a pop-out.
  const wantsOwnWindow =
    threadPopout?.value ||
    (parsed.hostname === 'compose' && composePopoutPlan(parsed.searchParams).popout);
  if (!wantsOwnWindow && win) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }

  try {
    const mailbox = MAILBOX_ROUTES[parsed.hostname];
    if (parsed.hostname === 'open') {
      if (targetAccountId) {
        activeManager.switchAccount(targetAccountId);
      }
    } else if (parsed.hostname === 'navigate') {
      const targetUrl = parsed.searchParams.get('url');
      if (targetUrl && isAllowedGmailNavigationUrl(targetUrl)) {
        if (targetUrl.includes('extsrc=cal') || targetUrl.includes('plid=')) {
          void handleCalendarSourceNavigation({
            targetUrl,
            targetAccountId,
            accountsManager: activeManager,
            parentWindow: win,
          });
        } else {
          activeManager.openInAccount(targetAccountId, targetUrl);
        }
      }
    } else if (mailbox) {
      activeManager.openInAccount(targetAccountId, `https://mail.google.com/mail/u/0/${mailbox}`);
    } else if (parsed.hostname === 'label' || parsed.hostname === 'category') {
      const name = parsed.pathname.replace(/^\//, '');
      if (name) {
        activeManager.openInAccount(
          targetAccountId,
          `https://mail.google.com/mail/u/0/#${parsed.hostname}/${name}`,
        );
      }
    } else if (parsed.hostname === 'search') {
      const query = parsed.searchParams.get('q') || parsed.searchParams.get('query') || '';
      if (query.trim()) {
        activeManager.openInAccount(
          targetAccountId,
          `https://mail.google.com/mail/u/0/#search/${encodeURIComponent(query.trim())}`,
        );
      } else {
        if (targetAccountId) {
          activeManager.switchAccount(targetAccountId);
        }
        activeManager.focusSearchInActiveView();
      }
    } else if (parsed.hostname === 'compose') {
      const fields = parsed.searchParams.toString();
      const plan = composePopoutPlan(parsed.searchParams);
      if (plan.overrodeAccountView) {
        log.info('popout=0 ignored: a compose link carrying fields opens in its own window');
      }
      const wantsPopout = plan.popout;
      if (targetAccountId) {
        activeManager.switchAccount(targetAccountId);
        if (wantsPopout) {
          void activeManager.triggerComposePopout(fields || undefined, targetAccountId);
        } else {
          void activeManager.triggerMailAction('compose', targetAccountId);
        }
      } else {
        void composeWithoutAccount(fields || undefined, wantsPopout);
      }
    } else if (parsed.hostname === 'thread') {
      const threadId = parsed.pathname.replace(/^\//, '');
      // `?action=` names what to do with the thread, defaulting to opening it. Triage was
      // already answered above, so what arrives here is a link that asks to be looked at:
      // anything else is an action this build does not offer, and is logged as such.
      const action = asThreadAction(parsed.searchParams.get('action') ?? 'open');
      if (threadId && action) {
        let accountId: AccountId | undefined;
        if (targetAccountId) {
          const acc = findAccountByIdOrEmail(activeManager.getAccounts(), targetAccountId);
          if (!acc) {
            log.warn(`Named account ${targetAccountId} is not configured; thread link dropped`);
            return;
          }
          accountId = acc.id;
        }
        if (!accountId) {
          const accounts = activeManager.getAccounts();
          if (accounts.length > 1) {
            const picked = await chooseComposeAccount(activeManager, {
              title: uiString('dialog.threadAccount.title'),
              message: uiString('dialog.threadAccount.message'),
              detail: uiString('dialog.threadAccount.detail'),
              parentWindow: win,
            });
            if (!picked) return;
            accountId = picked.id;
          } else {
            accountId = activeManager.getActiveAccountId();
          }
        }
        if (!accountId) return;
        if (threadPopout?.value) {
          void activeManager.openThreadPopout(accountId, threadId).then((opened: boolean) => {
            if (!opened) reportLinkFailure(url, threadId, win);
          });
          return;
        }
        // Not getActiveWebContentsView(): account views are loaded lazily, so
        // the target account's view may not exist yet. This is the same path a
        // notification click takes — it switches account, materialises the view
        // and skips the navigation if the thread is already open.
        void activeManager
          .performThreadAction(accountId, threadId, action)
          .then((opened: boolean) => {
            // The open drops in silence when a dialog is up or Gmail is not showing.
            if (!opened) reportLinkFailure(url, threadId, win);
          });
      } else if (threadId) {
        // A thread with an action this build does not serve is still a named target.
        reportLinkFailure(url, threadId, win);
      }
    }
  } catch (err) {
    log.error('Failed to parse protocol URL:', redactUrl(url), err);
  }
}

/** Says a link that named a thread failed to open it, at the tier the rule picks. */
function reportLinkFailure(rawUrl: string, threadId: string, win: BaseWindow | null): void {
  // The id alone: the link itself carries a recipient or a search, and this file is written
  // to disk and attached to bug reports.
  log.warn(`Deep link could not open thread ${threadId}: ${redactUrl(rawUrl)}`);
  if (deepLinkFailureReport('namedTargetFailed') !== 'dialog') return;
  void showDeepLinkFailureDialog(win, DEEP_LINK_FAILURE_KEYS, threadId, uiString);
}

// macOS open-url event listener for mailto: and magimail:// links
app.on('open-url', (event, url) => {
  event.preventDefault();
  log.info('open-url received:', redactUrl(url));
  // Buffered raw, not converted: the dispatch converts, and converting here as well logs a
  // dropped Google-scheme link twice. The cold launch reads this through `accountIdFromLink`,
  // which converts for itself.
  if (app.isReady() && initialised) {
    void dispatchProtocolUrl(url);
  } else {
    pendingMailtoUrl = url;
  }
});

function getPreloadPath(): string {
  const preload = path.resolve(__dirname, 'preload.js');
  if (!fs.existsSync(preload)) {
    log.error(`No preload script found at ${preload}`);
  }
  return preload;
}

/**
 * Runs a triage action across the window boundary.
 *
 * Routes directly to the account's MailboxSource triageThread method.
 */
async function routeThreadAction(
  accountId: AccountId,
  threadId: string,
  action: TriageAction,
): Promise<ThreadActionOutcome> {
  const targetAccount = findAccountByIdOrEmail(getAccountStore().list(), accountId);
  const resolvedAccountId = targetAccount ? targetAccount.id : accountId;
  const source = mailboxSources?.getMailboxSource(resolvedAccountId);
  if (source) {
    const ok = await source.triageThread(threadId, action);
    return ok ? 'ok' : 'failed';
  }
  return 'failed';
}

function accountSurfacesContext(): AccountSurfacesContext {
  return {
    store: getAccountStore(),
    manager: () => accountsManager,
    restrictedAccounts,
    lastWidgetMessages,
    hooks: {
      updateApplicationMenu: () => updateApplicationMenu(getPreloadPath()),
      pushAccountsToSettings: (accounts) => pushSettings({ accounts }),
      updateTrayData: (accounts, totalUnread, state) =>
        getMenuBarManager().updateTrayData(accounts, totalUnread, state),
      refreshWidgetCache: (accounts, total) =>
        void refreshWidgetCache(getMailboxSources(), accounts, total),
      updateDockBadge,
      getFocusedArrivals: () => getMailboxSources().getFocusedArrivals(),
      calculateAggregateUnread,
      calculateAggregateBadge,
      clearAccountPartition: (account) => {
        const ses = session.fromPartition(account.partition);
        void ses.clearStorageData().catch((err: unknown) => {
          log.warn(`Could not clear the session for the removed account ${account.id}:`, err);
        });
        void ses.clearCache().catch(() => {});
      },
      loadSettings,
      saveSetting: (key, value) => saveSetting(key, value),
    },
  };
}

/** Redraws the app-level surfaces that show the configured account list. */
function refreshAccountSurfaces(): void {
  refreshAccountSurfacesFrom(accountSurfacesContext());
}

/**
 * App-lifetime work when configured accounts change.
 *
 * Attached once to the store, not to a window's manager, so the tray and settings
 * window stay in step while the main window is closed.
 */
function handleAccountStoreChange(change: AccountChange): void {
  applyAccountStoreChange(change, accountSurfacesContext());
}

function addAccount(name: string, color?: string): AccountConfig | undefined {
  if (!accountsManager) openWindowForAction(windowActionTarget, undefined, { show: false });
  const newAcc = accountsManager?.addAccount(name, color);
  if (!newAcc) return undefined;
  const accounts = focusedAccounts();
  publishAttentionSurfaces(accountSurfacesContext(), accounts, calculateAggregateUnread(accounts));
  return newAcc;
}

function createMainWindow(
  initialAccountId?: AccountId,
  {
    show = true,
    bounds,
    initialThread,
  }: {
    show?: boolean;
    bounds?: Rectangle;
    initialThread?: { threadId: string; url: string };
  } = {},
): BaseWindow {
  log.info('Creating main window');
  const preloadPath = getPreloadPath();

  const settings = loadSettings();
  const options = createMainWindowOptions({
    title: uiString('window.main.title'),
    width: 1280,
    height: 850,
    minWidth: 960,
    minHeight: 600,
    // Set when this window is a replacement, so it returns to where the user had it.
    bounds,
    ...(settings.transparentBackground
      ? {}
      : {
          vibrancy: undefined as unknown as 'sidebar',
          visualEffectState: undefined as unknown as 'active',
          backgroundColor: getGoogleSurfaceColor(Boolean(themeManager?.isDark())),
        }),
  });

  const win = new BaseWindow(options);
  win.on('closed', () => {
    log.info('Main window closed');
  });

  // Initialize multi-account manager with WebContentsViews and ThemeManager
  accountsManager = new AccountsManager(
    win,
    preloadPath,
    { loadSettings, saveSetting },
    getAccountStore(),
    themeManager || undefined,
    mailboxSources ?? undefined,
  );

  // The pair dates a blank window against the suspension before it; visibility and
  // display show a system hide during a display change.
  win.on('show', () => log.info(`Main window shown ${describeWindow(win)}`));
  win.on('hide', () => {
    const reason = app.isHidden() ? 'user' : 'system';
    log.info(`Main window hidden ${describeWindow(win, { hiddenReason: reason })}`);
  });
  // The filter is read at launch, which can be before the first window and so before the
  // manager it is applied to. Without this a filter that arrived with the window closed
  // would be lost when the next window is built.
  accountsManager.setFocusFilter(getActiveFocusFilter());
  // Named before `initialize()` builds the first view, so a cold launch from a widget
  // or notification opens on the account and thread the link named.
  const launchThread = initialThread ?? pendingInitialThread;
  pendingInitialThread = undefined;
  accountsManager.setInitialAccountId(initialAccountId, launchThread);
  findInPageController = new FindInPageController(
    win,
    () => accountsManager?.getActiveWebContentsView()?.webContents,
    uiStringTemplate,
  );
  accountsManager.onAccountSwitched = () => {
    findInPageController?.updateTarget();
  };
  // Window-scoped redraws. App-lifetime reactions live on the store subscription below.
  accountsManager.onAccountsChanged = () => {
    refreshAccountSurfaces();
  };
  accountsManager.onThreadStateChanged = (isThread) => updateApplicationMenu(preloadPath, isThread);
  accountsManager.onHistoryChanged = () => updateApplicationMenu(preloadPath);
  accountsManager.onGmailSignIn = (accountId) => {
    void mailboxSources?.getMailboxSource(accountId)?.refresh();
  };
  accountsManager.onUnreadChanged = handleUnreadChanged;
  const syncActiveAccountFocus = () => {
    const isWindowActive = Boolean(
      mainWindow && mainWindow.isFocused() && !mainWindow.isMinimized() && mainWindow.isVisible(),
    );
    accountsManager?.setWindowFocused(isWindowActive);
    const activeId = accountsManager?.getActiveAccountId();

    for (const [id, source] of mailboxSources?.getMailboxSources().entries() ?? []) {
      const isThisAccountFocused = isWindowActive && id === activeId;
      const absent = accountsManager?.getAbsentCategoriesForAccount(id) || [];
      source.setFocusAndMissingCategories(isThisAccountFocused, absent);
    }
  };

  accountsManager.onAccountSwitched = () => {
    syncActiveAccountFocus();
  };
  accountsManager.onMissingCategoriesChanged = () => {
    syncActiveAccountFocus();
  };
  accountsManager.onAbsentCategoriesChanged = (accountId, absent) => {
    const source = mailboxSources?.getMailboxSource(accountId);
    if (source) {
      const isWindowActive = Boolean(
        mainWindow && mainWindow.isFocused() && !mainWindow.isMinimized() && mainWindow.isVisible(),
      );
      const isThisAccountFocused =
        isWindowActive && accountId === accountsManager?.getActiveAccountId();
      source.setFocusAndMissingCategories(isThisAccountFocused, absent);
      if (absent.length > 0 && isThisAccountFocused) {
        void source.handleMailboxChangeHint();
      }
    }
  };

  if (mainWindow) {
    mainWindow.on('focus', () => syncActiveAccountFocus());
    mainWindow.on('blur', () => syncActiveAccountFocus());
    mainWindow.on('minimize', () => syncActiveAccountFocus());
    mainWindow.on('restore', () => syncActiveAccountFocus());
    mainWindow.on('hide', () => syncActiveAccountFocus());
    mainWindow.on('show', () => syncActiveAccountFocus());
  }

  accountsManager.initialize();
  if (process.env.DEBUG || process.env.NODE_ENV !== 'production') {
    (globalThis as unknown as { __accountsManager: unknown }).__accountsManager = accountsManager;
    (globalThis as unknown as { __mailboxSources: unknown }).__mailboxSources =
      mailboxSources?.getMailboxSources();
  }

  // Handle actions from the native SwiftUI toolbar
  onNativeToolbarAction((action, value) => {
    switch (action) {
      case 'addAccount':
        addAccount(uiString('account.defaultName'));
        break;
      case 'switchAccount': {
        const accountId = parseAccountOrLog(value, 'toolbar switchAccount');
        if (accountId) accountsManager?.switchAccount(accountId);
        break;
      }
      case 'newMessage':
        void composeFromMainWindow({ popout: true });
        break;
      case 'archive':
        accountsManager?.triggerMailAction('archive');
        break;
      case 'trash':
        accountsManager?.triggerMailAction('trash');
        break;
      case 'toggleRead':
        accountsManager?.toggleReadState();
        break;
      case 'reply':
        accountsManager?.triggerMailAction('reply');
        break;
      case 'replyAll':
        accountsManager?.triggerMailAction('replyAll');
        break;
      case 'forward':
        accountsManager?.triggerMailAction('forward');
        break;
      case 'goBack':
        log.info('Back from the trackpad or a mouse side button');
        accountsManager?.goBack();
        break;
      case 'goForward':
        log.info('Forward from the trackpad or a mouse side button');
        accountsManager?.goForward();
        break;
      case 'print':
        accountsManager?.printActiveView();
        break;
      case 'exportPdf':
        accountsManager?.exportActiveThreadToPdf();
        break;
      case 'copyLink':
        accountsManager?.copyActiveThreadLink();
        break;
      case 'shareLink':
        accountsManager?.shareActiveThreadLink();
        break;
      case 'sharePdf':
        accountsManager?.shareActiveThreadAsPdf();
        break;
      case 'copyWebLink':
        accountsManager?.copyActiveThreadWebLink();
        break;
      case 'copyAppLink':
        void accountsManager?.copyActiveThreadAppLink();
        break;
      case 'search': {
        const activeView = accountsManager?.getActiveWebContentsView();
        if (viewIsAlive(activeView)) {
          activeView.webContents.loadURL(
            `https://mail.google.com/mail/u/0/#search/${encodeURIComponent(value)}`,
          );
        }
        break;
      }
    }
  });

  // BaseWindow has no ready-to-show (no internal page to paint). Show immediately after
  // layout — the WebContentsViews render into the window. A window built for an action
  // rather than for the user stays in the background, and is told so explicitly because a
  // window created hidden never fires `hide`; the default-client prompt goes with the
  // showing, since it is a modal nobody asked to see.
  if (show) {
    win.show();
    defaultClientManager?.checkOnStartup(win);
  } else {
    accountsManager?.handleWindowHidden();
  }
  accountsManager?.updateLayout();

  win.on('closed', () => {
    // Before the manager goes, so a relaunch restores the account that was last on
    // screen.
    accountsManager?.persistActiveAccount();
    // The account views outlive the window: nothing else closes them, so without
    // this they hold a renderer each until quit, and their suspend timers fire a few
    // minutes later against a destroyed window.
    accountsManager?.suspendAllAccounts();
    accountsManager?.dispose();
    // Release the native toolbar with the window it was attached to, so a
    // window recreated from the dock gets a fresh one.
    detachNativeToolbar();
    findInPageController?.destroy();
    findInPageController = null;
    mainWindow = null;
    accountsManager = null;
  });

  return win;
}

/**
 * Serves a reload request: Cmd+R, or Reload in the View menu.
 *
 * It rebuilds the window rather than the account view, for the same reason Magical
 * does. A view rebuild is the cheaper repair, and the right one when only the view's
 * compositor has died, but on 29 October twenty of them ran in twenty seconds in
 * Magical with the window still blank until it was closed and rebuilt. A reload
 * request is a user asking for their mail back, so it does the repair that works.
 */
function reloadMailbox(): void {
  windowRebuilder.rebuild('reload requested');
}

// Chromium performance switches — disable unused browser subsystems
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-domain-reliability');
app.commandLine.appendSwitch('disable-component-update');
app.commandLine.appendSwitch('disable-default-apps');
app.commandLine.appendSwitch('disable-extensions');
app.commandLine.appendSwitch(
  'disable-features',
  [
    'AutofillServerCommunication',
    'CalculateNativeWinOcclusion',
    'InterestFeedContentSuggestions',
    'MediaSessionService',
    'HardwareMediaKeyHandling',
    'Translate',
    'CertificateTransparencyComponentUpdater',
  ].join(','),
);
app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');
app.commandLine.appendSwitch('disable-gpu-memory-buffer-video-frames');

// V8 heap cap — prevents old-space from bloating to 500MB+ on 64-bit macOS.
// 256MB is well above Gmail's typical working set (~150MB); it just forces GC to
// collect sooner rather than letting garbage accumulate. Total renderer RSS will
// still be ~400-470MB due to DOM, compositor tiles, and shared libs outside V8.
app.commandLine.appendSwitch('js-flags', '--max-old-space-size=256');

// Ensure standard WebKit/Chromium runtime identity before app ready
app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled');

app.userAgentFallback = DEFAULT_CLEAN_USER_AGENT;

// Ensure single instance
const hasLock = app.requestSingleInstanceLock();

if (!hasLock) {
  log.warn('Single instance lock not acquired; quitting');
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    // On macOS, protocol URLs may arrive as argv in second instance
    const protocolUrl = argv.find(isIncomingLinkArg);
    if (protocolUrl && initialised) {
      log.info('second-instance URL:', redactUrl(protocolUrl));
      void dispatchProtocolUrl(protocolUrl);
    }
    if (!mainWindow) mainWindow = createMainWindow();
    else {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    log.info('App ready');
    setUiLocale(app.getLocale());
    app.setAboutPanelOptions({
      applicationName: 'Magimail',
      applicationVersion: app.getVersion(),
      copyright: 'Copyright © 2026 Alex Haslam',
      credits:
        'Not affiliated with Google LLC or Apple Inc. Gmail is a trademark of Google LLC. Mac and macOS are trademarks of Apple Inc.',
      website: WEBSITE_URL,
    });
    if (await enforcePrereleaseBuildExpiry()) return;
    logDisplayEnvironment();
    // Before any view exists, so the first injection already uses the override.
    if (initCssOverride(process.argv)) {
      watchCssOverride(() => accountsManager?.reapplyStyles());
    }
    const preloadPath = getPreloadPath();

    // 1. Initialize Managers
    themeManager = new ThemeManager();
    defaultClientManager = new DefaultClientManager();
    setDefaultClientManager(defaultClientManager);

    // The free-function modules read settings through an injected store rather
    // than reaching for the file themselves; wired once here, before any of
    // them can run.
    setLinksSettingsStore({ loadSettings });
    setNotificationSettingsStore({ loadSettings });
    setVerificationCodeFallback({
      resolveCode: (accountId, msg, timeoutMs) =>
        mailboxSources
          ?.getMailboxSource(accountId)
          ?.lookupVerificationCode?.(msg.id, msg.threadId, timeoutMs) ?? Promise.resolve(null),
      isStillUnread: (accountId, msg) =>
        mailboxSources?.getMailboxSource(accountId)?.isMessageUnread?.(msg.id, msg.threadId) ??
        true,
    });
    setDockSettingsStore({ loadSettings });
    setAccountPickerSettingsStore({ loadSettings });
    setComposeSettingsStore({ loadSettings });

    // Before the Settings window can open, so it is handed the reconciled value rather
    // than a stale one the user already changed in System Settings.
    reconcileLaunchAtLogin({ loadSettings, saveSetting });

    // Built before anything below publishes a surface, so no hook runs against an owner
    // that is still being constructed, and once here so the sources outlive every window.
    mailboxSources = new MailboxSources(
      getAccountStore(),
      { loadSettings },
      {
        onPollResult: handlePollResult,
        onUnreadChanged: handleUnreadChanged,
        onArrivalsChanged: handleArrivalsChanged,
      },
    );
    // The filter decides what the tray lists and what the banners say, so it is read before
    // anything that draws or posts. It is read here because this is what posts the banners,
    // and a reader behind anything else hands over a filter that is already stale by the
    // time the decision is made.
    onFocusFilterChanged((filter) => {
      handleFocusFilterChange(filter, {
        manager: () => accountsManager,
        refreshAccountSurfaces,
        pushFocusFilterState,
      });
    });
    getAccountStore().onChanged(handleAccountStoreChange);
    startFocusFilterWatcher(() =>
      getAccountStore()
        .list()
        .map((a) => a.id),
    );
    // The counts seeded from disk reach the dock badge here, once main holds the owner the
    // surfaces read them from and the filter above has been read: the total counts only the
    // accounts the stored filter includes, so a report ahead of that read wrote a badge
    // counting the accounts the Focus excludes until the read corrected it in the same tick.
    mailboxSources.reportArrivals();

    syncExtensionLogs(logDirectory());

    // Takes back staging that earlier runs, or a crash mid-share, left on disk.
    sweepAbandonedShareStaging();

    prepareNotifications();

    function handleSettingsEvent(method: string, params: Record<string, unknown>): void {
      if (method === 'settings.changed') {
        const key = params.key as string;
        const value = params.value;
        if (key === 'claimDefaultReader') {
          // Settings → General, the row's button. The row is redrawn from the push below
          // rather than assuming the claim took.
          const claimed = defaultClientManager?.setAsDefault() ?? false;
          log.info(`Claiming mailto: from Settings: ${claimed ? 'ok' : 'refused'}`);
          pushDefaultReaderState();
          return;
        }
        if (key === 'theme') {
          themeManager?.setTheme(value as 'system' | 'light' | 'dark');
          updateApplicationMenu(preloadPath);
        } else if (key === 'collectDiagnostics') {
          void handleCollectDiagnostics(
            mainWindow,
            accountsManager,
            getAccountStore().list(),
            mailboxSources?.getMailboxSources().size ?? 0,
            getMenuBarManager().isTrayCreated(),
          );
        } else {
          saveSetting(key, value);
          // Trigger side effects for specific settings
          if (key === 'pollIntervalSeconds' && typeof value === 'number') {
            const current = loadSettings();
            mailboxSources?.setPollIntervals(value, current.pollIntervalBatterySeconds);
          }
          if (key === 'pollIntervalBatterySeconds' && typeof value === 'number') {
            const current = loadSettings();
            mailboxSources?.setPollIntervals(current.pollIntervalSeconds, value);
          }
          if (key === 'inactiveAccountSuspendMinutes' && typeof value === 'number') {
            accountsManager?.setSuspendDelayMinutes(value);
          }
          if (key === 'launchAtLogin') {
            applyLaunchAtLogin(Boolean(value));
          }
          if (key === 'quickComposeHotkey') {
            syncQuickComposeShortcut();
          }
          if (key === 'showMenuBarTray') {
            const menuBar = getMenuBarManager();
            if (value && !menuBar.isTrayCreated()) {
              menuBar.createTray();
              const accounts = focusedAccounts();
              publishTray(accountSurfacesContext(), accounts, calculateAggregateUnread(accounts));
            } else if (!value && menuBar.isTrayCreated()) {
              menuBar.destroyTray();
            }
          }
          if (key === 'dockBadgeMode') {
            refreshDockBadge();
          }
          if (key === 'menuBarUnreadDisplay' || key === 'menuBarUnreadOnly') {
            const accounts = focusedAccounts();
            publishTray(accountSurfacesContext(), accounts, calculateAggregateUnread(accounts));
          }
          if (key === 'hidePromotionAds' || key === 'hideSidebar') {
            if (value) {
              accountsManager?.reapplyStyles();
            } else {
              accountsManager?.reloadActiveView();
            }
          }
          if (key === 'transparentBackground') {
            const mainWin = accountsManager?.getMainWindow();
            if (mainWin) {
              if (value) {
                mainWin.setVibrancy('sidebar');
                mainWin.setBackgroundColor('#00000000');
              } else {
                mainWin.setVibrancy(null);
                mainWin.setBackgroundColor(getGoogleSurfaceColor(Boolean(themeManager?.isDark())));
              }
            }
          }
          if (key.startsWith('notifications.')) {
            accountsManager?.recalculateMissingCategories();
            const updatedNotifications = loadSettings().notifications;
            mailboxSources?.updateNotificationSettings(updatedNotifications);
            mailboxSources?.requestImmediatePoll();
          }
          if (key === 'menuBarVerificationCodes' || key === 'verificationCodeDurationMinutes') {
            void refreshVerificationCode();
          }
        }
      } else if (method === 'account.add') {
        addAccount(
          typeof params.name === 'string' && params.name
            ? params.name
            : uiString('account.defaultName'),
          typeof params.color === 'string' ? params.color : undefined,
        );
      } else if (method === 'account.remove') {
        const accountId = parseAccountOrLog(params.accountId, 'account.remove');
        if (accountId) {
          if (accountsManager) accountsManager.removeAccount(accountId);
          else if (getAccountStore().list().length > 1) getAccountStore().remove(accountId);
        }
        const accounts = focusedAccounts();
        publishAttentionSurfaces(
          accountSurfacesContext(),
          accounts,
          calculateAggregateUnread(accounts),
        );
      } else if (method === 'account.reorder') {
        if (Array.isArray(params.accountIds)) {
          const accountIds = params.accountIds
            .map((id) => parseAccountId(id))
            .filter((id): id is AccountId => id !== undefined);
          const invalid = params.accountIds.length - accountIds.length;
          if (invalid > 0) {
            log.warn(`Dropping account.reorder: ${invalid} invalid account id(s)`);
          } else {
            getAccountStore().reorder(accountIds);
          }
        }
        const accounts = focusedAccounts();
        publishAttentionSurfaces(
          accountSurfacesContext(),
          accounts,
          calculateAggregateUnread(accounts),
        );
      } else if (method === 'account.update') {
        const accountId = parseAccountOrLog(params.accountId, 'account.update');
        if (accountId) {
          getAccountStore().update(accountId, (account) => {
            if (params.name !== undefined) account.name = params.name as string;
            if (params.color !== undefined) account.color = params.color as string;
            if (params.browserProfile !== undefined) {
              account.browserProfile = params.browserProfile as string;
            }
          });
        }
        const accounts = focusedAccounts();
        publishAttentionSurfaces(
          accountSurfacesContext(),
          accounts,
          calculateAggregateUnread(accounts),
        );
      } else if (method === 'account.resetSession') {
        // Settings → Accounts on the account selected in its list, which is not
        // necessarily the one on screen, so the id travels with the event.
        const accountId = parseAccountOrLog(params.accountId, 'account.resetSession');
        if (accountId) {
          if (accountsManager) {
            void accountsManager.resetSession(accountId).catch((err: unknown) => {
              log.warn(`Could not reset the session for ${accountId}:`, err);
            });
          } else {
            // Clearing a partition needs no window; the Settings window outlives it.
            const account = getAccountStore().get(accountId);
            if (account) {
              void clearAccountSession(account).catch((err: unknown) => {
                log.warn(`Could not reset the session for ${account.id}:`, err);
              });
            }
          }
        }
      } else if (method === 'account.signIn') {
        const accountId = parseAccountOrLog(params.accountId, 'account.signIn');
        if (accountId) {
          // Settings → Accounts on a row whose session has expired. The Settings window
          // outlives the main one, so the window holding the account being signed into may be
          // gone; it is built rather than the press dropped, and raised, because signing in
          // asks to look at the page Google serves.
          openWindowForAction(windowActionTarget, accountId);
          if (mainWindow?.isMinimized()) mainWindow.restore();
          accountsManager?.switchAccount(accountId);
        }
      }
    }

    // 1b. Connect the Settings window, which the addon draws in this process. Without it the
    // window cannot open at all, which is a packaging failure rather than a runtime one.
    if (!setSettingsEventHandler(handleSettingsEvent)) {
      log.warn('The native addon will not load; the Settings window cannot open');
    }

    // 2. Setup IPC listeners
    ipcMain.handle(IPC_CHANNELS.GET_APP_VERSION, () => app.getVersion());

    ipcMain.handle(IPC_CHANNELS.THEME_GET_STATE, () => themeManager?.isDark() || false);

    ipcMain.handle(IPC_CHANNELS.GET_ACCOUNTS, () => ({
      accounts: getAccountStore().list(),
      activeAccountId: accountsManager?.getActiveAccountId() || '',
    }));

    // A renderer noticed its mailbox move (see the title observer in
    // apps/magimail/src/preload.ts). Nudge that account's poller so the badge
    // catches up without waiting for the next scheduled tick. The feed response
    // is still what sets the count — this only changes *when* we ask.
    ipcMain.on(IPC_CHANNELS.MAILBOX_CHANGE_HINT, (event) => {
      const accountId = accountsManager?.getAccountIdForWebContentsId(event.sender.id);
      if (accountId) {
        void mailboxSources?.getMailboxSource(accountId)?.handleMailboxChangeHint();
      }
    });

    ipcMain.on(IPC_CHANNELS.DOM_UNREAD_UPDATE, (event, report) => {
      const accountId = accountsManager?.getAccountIdForWebContentsId(event.sender.id);
      if (accountId && report) {
        accountsManager?.handleDomUnreadUpdate(accountId, report);
      }
    });

    ipcMain.on(IPC_CHANNELS.NETWORK_STATUS_CHANGED, (_event, isOnline: boolean) => {
      if (isOnline) {
        accountsManager?.handleNetworkStatusChange(true);
        mailboxSources?.requestImmediatePoll();
      }
      const accounts = focusedAccounts();
      publishTray(accountSurfacesContext(), accounts, calculateAggregateUnread(accounts), {
        isOffline: !isOnline,
      });
    });

    ipcMain.on(IPC_CHANNELS.SWITCH_ACCOUNT, (_event, accountId: unknown) => {
      const parsed = parseAccountOrLog(accountId, 'switchAccount IPC');
      if (parsed) accountsManager?.switchAccount(parsed);
    });

    ipcMain.on(IPC_CHANNELS.ACTION_NEW_MESSAGE, () => {
      void composeFromMainWindow();
    });

    const nudgeActivePoller = () => {
      const activeId = accountsManager?.getActiveAccountId();
      if (activeId) {
        void mailboxSources?.getMailboxSource(activeId)?.handleMailboxChangeHint();
      }
    };

    ipcMain.on(IPC_CHANNELS.ACTION_ARCHIVE, () => {
      accountsManager?.triggerMailAction('archive');
      nudgeActivePoller();
    });

    ipcMain.on(IPC_CHANNELS.ACTION_TRASH, () => {
      accountsManager?.triggerMailAction('trash');
      nudgeActivePoller();
    });

    ipcMain.on(IPC_CHANNELS.ACTION_TOGGLE_READ, () => {
      accountsManager?.toggleReadState();
      nudgeActivePoller();
    });

    ipcMain.on(IPC_CHANNELS.ACTION_REPLY, () => {
      accountsManager?.triggerMailAction('reply');
    });

    ipcMain.on(IPC_CHANNELS.ACTION_REPLY_ALL, () => {
      accountsManager?.triggerMailAction('replyAll');
    });

    ipcMain.on(IPC_CHANNELS.ACTION_FORWARD, () => {
      accountsManager?.triggerMailAction('forward');
    });

    ipcMain.on(IPC_CHANNELS.ACTION_SEARCH, () => {
      accountsManager?.focusSearchInActiveView();
    });

    ipcMain.on(IPC_CHANNELS.PERFORM_SEARCH, (_event, query: string) => {
      const activeView = accountsManager?.getActiveWebContentsView();
      if (viewIsAlive(activeView)) {
        activeView.webContents.loadURL(
          `https://mail.google.com/mail/u/0/#search/${encodeURIComponent(query)}`,
        );
      }
    });

    // Settings IPC handlers
    ipcMain.handle(IPC_CHANNELS.SETTINGS_GET, (_event, key?: string) => {
      const settings = loadSettings();
      if (key === 'theme') return themeManager?.getTheme() || 'system';
      return settings;
    });

    ipcMain.handle(IPC_CHANNELS.ACCOUNTS_GET_CONFIG, () => {
      return getAccountStore().list();
    });

    ipcMain.handle(IPC_CHANNELS.ACCOUNTS_ADD, (_event, name: string, color?: string) => {
      return addAccount(name, color);
    });

    ipcMain.handle(IPC_CHANNELS.ACCOUNTS_REMOVE, (_event, accountId: unknown) => {
      const parsed = parseAccountOrLog(accountId, 'accounts.remove IPC');
      let res = false;
      if (parsed) {
        if (accountsManager) res = accountsManager.removeAccount(parsed);
        else if (getAccountStore().list().length > 1) {
          res = Boolean(getAccountStore().remove(parsed));
        }
      }
      const accounts = focusedAccounts();
      publishAttentionSurfaces(
        accountSurfacesContext(),
        accounts,
        calculateAggregateUnread(accounts),
      );
      return res;
    });

    ipcMain.handle(
      IPC_CHANNELS.ACCOUNTS_UPDATE_CONFIG,
      (_event, accountId: unknown, updates: { name?: string; color?: string }) => {
        const parsed = parseAccountOrLog(accountId, 'accounts.updateConfig IPC');
        const res = parsed
          ? getAccountStore().update(parsed, (account) => {
              if (updates.name !== undefined) account.name = updates.name;
              if (updates.color !== undefined) account.color = updates.color;
            })
          : undefined;
        const accounts = focusedAccounts();
        publishAttentionSurfaces(
          accountSurfacesContext(),
          accounts,
          calculateAggregateUnread(accounts),
        );
        return res;
      },
    );

    // Handle poll interval changes
    ipcMain.handle(IPC_CHANNELS.SETTINGS_SET, (_event, key: string, value: unknown) => {
      if (key === 'theme') {
        themeManager?.setTheme(value as 'system' | 'light' | 'dark');
        updateApplicationMenu(preloadPath);
        return true;
      }
      if (key === 'openSettingsPane') {
        openSettingsWindow(value as string, getAccountStore().list());
        return true;
      }
      saveSetting(key, value);
      if (key === 'pollIntervalSeconds' && typeof value === 'number') {
        const current = loadSettings();
        mailboxSources?.setPollIntervals(value, current.pollIntervalBatterySeconds);
      }
      if (key === 'pollIntervalBatterySeconds' && typeof value === 'number') {
        const current = loadSettings();
        mailboxSources?.setPollIntervals(current.pollIntervalSeconds, value);
      }
      if (key === 'inactiveAccountSuspendMinutes' && typeof value === 'number') {
        accountsManager?.setSuspendDelayMinutes(value);
      }
      if (key === 'showMenuBarTray') {
        const menuBar = getMenuBarManager();
        if (value && !menuBar.isTrayCreated()) {
          menuBar.createTray();
          const accounts = focusedAccounts();
          publishTray(accountSurfacesContext(), accounts, calculateAggregateUnread(accounts));
        } else if (!value && menuBar.isTrayCreated()) {
          menuBar.destroyTray();
        }
      }
      if (key === 'dockBadgeMode') {
        refreshDockBadge();
      }
      if (key === 'menuBarUnreadDisplay' || key === 'menuBarUnreadOnly') {
        const accounts = focusedAccounts();
        publishTray(accountSurfacesContext(), accounts, calculateAggregateUnread(accounts));
      }
      // Appearance settings: hot-apply when turning on, full reload when untoggling
      if (key === 'hidePromotionAds' || key === 'hideSidebar') {
        if (value) {
          accountsManager?.reapplyStyles();
        } else {
          accountsManager?.reloadActiveView();
        }
      }
      if (key === 'transparentBackground') {
        const mainWin = accountsManager?.getMainWindow();
        if (mainWin) {
          if (value) {
            mainWin.setVibrancy('sidebar');
            mainWin.setBackgroundColor('#00000000');
          } else {
            mainWin.setVibrancy(null);
            mainWin.setBackgroundColor(getGoogleSurfaceColor(Boolean(themeManager?.isDark())));
          }
        }
      }
      if (key.startsWith('notifications.')) {
        accountsManager?.recalculateMissingCategories();
        const updatedNotifications = loadSettings().notifications;
        mailboxSources?.updateNotificationSettings(updatedNotifications);
        mailboxSources?.requestImmediatePoll();
      }
      if (key === 'menuBarVerificationCodes' || key === 'verificationCodeDurationMinutes') {
        void refreshVerificationCode();
      }
      return true;
    });

    // 3. Setup Application Menu
    updateApplicationMenu(preloadPath);

    // 4. Create Main Window
    //
    // A cold launch can carry a mailto: or magimail:// link. It is read before the
    // window exists because `AccountsManager.initialize()` is what loads an account's
    // view, so the account the link names has to be known by then.
    const argvUrl = process.argv.find(isIncomingLinkArg);
    // Held raw, because the dispatch converts and does the logging; the two readers below
    // convert for themselves, since `accountIdFromLink` only understands our own scheme.
    const startupUrl = pendingMailtoUrl ?? argvUrl ?? null;
    const startupAccountId = startupUrl ? accountIdFromLink(incomingLink(startupUrl)) : undefined;
    if (startupUrl) {
      log.info(
        `Cold launch protocol URL detected: ${redactUrl(startupUrl)} ` +
          `targetAccount=${startupAccountId ?? 'none'}`,
      );
    }

    mainWindow = createMainWindow(startupAccountId, {
      initialThread: startupUrl ? initialThreadFromLink(incomingLink(startupUrl)) : undefined,
    });

    // With no accounts there is no inbox to draw, so open the only surface that can add one.
    if (getAccountStore().list().length === 0) {
      log.info('No accounts configured; opening Settings on the Accounts tab');
      openSettingsWindow('accounts', getAccountStore().list());
    }

    // 4b. Hold ⌥⌘C if the setting says so. After the window, because the
    // handler composes through the managers it creates.
    syncQuickComposeShortcut();

    // 5. Create menu bar tray if enabled, and populate with initial account data
    {
      const settings = loadSettings();
      const accounts = focusedAccounts();
      const totalUnread = calculateAggregateUnread(accounts);
      if (settings.showMenuBarTray) getMenuBarManager().createTray();
      publishAttentionSurfaces(accountSurfacesContext(), accounts, totalUnread);
    }

    // 6. Start Gmail Atom feed pollers and notification routing
    // A banner outlives the window that scheduled it, so each of these serves itself without one:
    // tapping it asks to look at the message and raises the window, and a button is triage and
    // takes the direct write first, the same rule the links and the popover hold to.
    setNotificationClickHandler(({ accountId, messageId }) => {
      pendingInitialThread = {
        threadId: messageId,
        url: `https://mail.google.com/mail/u/0/#inbox/${messageId}`,
      };
      try {
        openWindowForAction(windowActionTarget, accountId)?.performThreadAction(
          accountId,
          messageId,
          'open',
        );
      } finally {
        pendingInitialThread = undefined;
      }
    });
    setNotificationActionHandler(({ accountId, messageId, action }) => {
      if (action === 'copyCode') {
        return;
      }
      const wanted = asThreadAction(action, TRIAGE_ACTIONS);
      if (!wanted) {
        log.warn(`Ignoring notification action this build does not offer: ${action}`);
        return;
      }
      void routeThreadAction(accountId, messageId, wanted as TriageAction);
    });

    // 7. Dispatch the startup protocol URL captured before the window, now that the
    // account it named is the one already loaded.
    if (startupUrl && accountsManager) {
      log.info('Dispatching startup protocol URL:', redactUrl(startupUrl));
      void dispatchProtocolUrl(startupUrl);
      pendingMailtoUrl = null;
    }

    // From here a protocol URL is dispatched rather than queued, so a window it needs is
    // built for it; see the `open-url` listener.
    initialised = true;

    // 8. Sleep / Wake Lifecycle Listener
    powerMonitor.on('resume', () => {
      log.info('System resumed from sleep, reloading active view and refreshing mailbox sources');
      accountsManager?.reloadActiveViewOnResume();
      for (const source of mailboxSources?.getMailboxSources().values() ?? []) {
        void source.handleWindowWakeOrUnhide();
      }
    });

    app.on('activate', () => {
      if (BaseWindow.getAllWindows().length === 0) {
        mainWindow = createMainWindow();
      } else if (mainWindow) {
        mainWindow.show();
      }
    });

    app.on('before-quit', () => {
      log.info('App shutting down; cleaning up pollers and sessions');
      isQuitting = true;
      releaseQuickComposeShortcut();
      menuBarManager?.destroyTray();
      mailboxSources?.stopMailboxSources();
      mailboxSources?.dispose();
      accountsManager?.persistActiveAccount();
      accountsManager?.suspendAllAccounts();
      accountsManager?.flushAccountSessions();
    });

    // After the tray teardown above, which is what queues the status item's last line: closing
    // the sink releases its queue, and those lines still reach `main.log`.
    app.on('will-quit', () => {
      closeNativeLog();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}
