import {
  app,
  BaseWindow,
  clipboard,
  dialog,
  Menu,
  nativeTheme,
  powerMonitor,
  session,
  shell,
  type Rectangle,
} from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import {
  prereleaseBuildExpiredMessage,
  configureSecretFiles,
  createMainWindowOptions,
  FindInPageController,
  getGoogleSurfaceColor,
  isDemoMode,
  isDomActionsForced,
  isPrereleaseBuildExpired,
  openWindowForAction,
  resolveUserDataPath,
  routeAcrossWindow,
  WEBSITE_URL,
  type WindowActionTarget,
  viewIsAlive,
  parseAccountId,
  WindowRebuilder,
  findAccountByIdOrEmail,
  type AccountId,
} from '@magic-apps/core';
import { closeNativeLog, localCacheKey, setSettingsEventHandler } from './native-addon.js';
import { AccountsManager, calendarPreloadPath, clearAccountSession } from './accounts-manager.js';
import { loadSettings, saveSetting, type MagicalSettings } from './settings-store.js';
import { buildWidgetCache, writeWidgetCache } from './widget-cache.js';
import { appGroupContainerPath, reloadNativeWidgets } from './native-widgets.js';
import { buildAppMenu } from './menu.js';
import { setUiLocale, uiString, uiStringTemplate } from './strings.js';
import { setClock } from './time-format.js';
import { followsDrawnRange, reportsDrawnRange } from './calendar-visible-range.js';
import { readMacForced24Hour, readMacLocale } from './mac-clock.js';
import {
  openSettingsWindow,
  pushAccountsToSettings,
  pushCalendarsToSettings,
  pushDefaultReaderState,
  pushSettingsToWindow,
} from './settings.js';
import { applyLaunchAtLogin, reconcileLaunchAtLogin } from './login-item.js';
import {
  attachNativeToolbar,
  onNativeToolbarAction,
  runToolbarCustomization,
  setNativeToolbarDateLock,
  setNativeToolbarMode,
  setNativeToolbarItemEnabled,
  setNativeToolbarShareUrl,
  updateNativeToolbarAccounts,
} from './native-toolbar.js';
import { chooseEventAccount, setAccountPickerSettingsStore } from './account-picker.js';
import { SidebarManager } from './sidebar-manager.js';
import { CALENDAR_MIN_HEIGHT, windowMinWidth } from './window-layout.js';
import { CALENDAR_BASE_URL } from './constants.js';
import { initDock, updateDockBadge } from './dock.js';
import { syncExtensionLogs } from './extension-logs.js';
import { handleCollectDiagnostics } from './diagnostics.js';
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
import { CalendarService } from './calendar-service.js';
import type { SourceHealth } from './calendar-poller.js';
import { dispatchNotice } from './notification-manager.js';
import {
  isAccountDisabledByFocus,
  isAccountSilencedByFocus,
  onFocusFilterChanged,
  startFocusFilterWatcher,
} from './focus-filter-manager.js';
import {
  GOOGLE_CALENDAR_PROTOCOL,
  accountForEid,
  accountIdFromLink,
  createPopoutDefault,
  incomingLink,
  isAllowedCalendarNavigationUrl,
  isIncomingLinkArg,
  MAGICAL_PROTOCOL,
  normalizeFeedUrl,
  parseImportLink,
  parsePopout,
  parseSubscriptionLink,
} from './event-links.js';
import { openExternalUrl, setLinksSettingsStore } from './links.js';
import { onIcsFile, readIcsFile, watchForIcsFiles } from './ics-handler.js';
import { claimDefaultReader, offerToBecomeDefault, promptSetAsDefault } from './default-client.js';
import { describeIcs, summariseIcs } from './ics-file.js';
import type { IcsImportOutcome } from './ics-import.js';
import type { WebcalSubscriptionOutcome } from './webcal-import.js';
import {
  MenuBarManager,
  type MenuBarSettings,
  type MenuBarWidgetCache,
} from './menubar-manager.js';
import { canRemoveAllAppData, removeAllAppDataAndQuit } from './remove-all-data.js';
import { SyncCalendarActionDriver } from './calendar-actions/sync-driver.js';
import { createAccount, type CalendarAccount } from './accounts.js';
import { AccountStore, type AccountChange } from './account-store.js';
import {
  handleAccountStoreChange as applyAccountStoreChange,
  handleFocusFilterChange,
  publishDockBadge,
  type AccountSurfacesContext,
} from './account-surfaces.js';
import { accountMenuAccounts, switchToMenuAccount } from './account-menu.js';
import { canonicaliseCalendarId } from './calendars.js';

// Replaced by tsup at build time with the Unix milliseconds the bundle was
// compiled at; see `prerelease-build-expiry.ts` in @magic-apps/core.
declare const __BUILD_TIMESTAMP__: number;

// A stable userData path across dev and packaged runs, so a signed-in account
// survives the switch between `pnpm dev` and the installed bundle.
app.name = 'Magical';
if (isDemoMode()) {
  // A demo is its own app identity, not just its own userData. Chromium names the
  // keychain item that wraps cookie encryption after the app, so without this a demo
  // shares `Magical Safe Storage` with the real install. An unpackaged build whose
  // signature that item does not trust can then invalidate the key for every profile at
  // once, demo included. The log directory is pinned back to the real one, so the
  // debugging skills keep reading a single `main.log`.
  const logsPath = app.getPath('logs');
  app.name = 'Magical-demo';
  app.setPath('logs', logsPath);
}
// Registered before `whenReady`, so a `magical://` link that launches the app is
// delivered rather than dropped. The same holds for a double-clicked `.ics`, which
// macOS delivers as `open-file` the moment the app starts.
// Claimed here but reported below, once the logger exists: moving the claim
// later would risk a launching link arriving before it is registered.
// `googlecalendar:` is Google Calendar's own scheme, and the form a link shared from a
// phone carries; claiming it is what makes that link land here rather than nowhere.
const protocolClaimed = [MAGICAL_PROTOCOL, GOOGLE_CALENDAR_PROTOCOL]
  .map((scheme) => ({ scheme, claimed: app.setAsDefaultProtocolClient(scheme) }))
  .filter((claim) => !claim.claimed);
watchForIcsFiles();
try {
  const userData = resolveUserDataPath({
    appName: 'Magical',
    appDataPath: app.getPath('appData'),
  });
  app.setPath('userData', userData);
} catch {
  // Already set.
}

// Before `whenReady`: Chromium reads the remote debugging port as it starts, so a
// switch appended later is ignored. Account views are the only way to see what
// Calendar's DOM is actually doing, and they are invisible to any other tool.
const debugPortArg = process.argv.find(
  (a) => a.startsWith('--debug-port=') || a === '--debug-port',
);
let debugPort: string | null = null;
if (debugPortArg) {
  debugPort = debugPortArg.includes('=') ? debugPortArg.split('=')[1] : '9223';
  app.commandLine.appendSwitch('remote-debugging-port', debugPort);
}

// Chromium performance switches — disable unused browser subsystems. Magimail has
// had these since it moved to BaseWindow; Magical was scaffolded without them, so its
// renderer is the one Chromium is free to mark occluded and pace like a background tab.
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

// Before anything that can throw. Writes to ~/Library/Logs/Magical/main.log --
// the app name decides the directory, so the two apps never share a file.
initLogging({ isPackaged: app.isPackaged });
logStartupBanner('Magical', app.getVersion());
installCrashHandlers({
  describeRenderer: (id) => accounts?.getAccountIdForWebContentsId(id),
  window: () => mainWindow,
  hiddenReason: () => currentHiddenReason ?? (app.isHidden() ? 'user' : undefined),
});
const log = createLogger('Main');

/** Parses an account id from a UI or link boundary and warns without including payload values. */
function parseAccountOrLog(value: unknown, context: string): AccountId | undefined {
  const accountId = parseAccountId(value);
  if (!accountId) log.warn(`Ignoring ${context}: no valid account id`);
  return accountId;
}

/** Reads the optional account parameter of an incoming link, warning only when it is present and invalid. */
function linkAccountId(url: URL): AccountId | undefined {
  const raw = url.searchParams.get('account');
  if (raw === null) return undefined;
  const accountId = parseAccountId(raw);
  if (!accountId) {
    log.warn(`Ignoring an invalid account parameter on a ${url.hostname || 'magical'} link`);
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

// Before the first read of settings, the event cache or the alert record. The key
// comes from the login keychain, which only a signed build can reach, so an
// unpackaged one keeps reading and writing plaintext.
configureSecretFiles({
  isPackaged: app.isPackaged,
  fetchKey: localCacheKey,
  logger: createLogger('SecretFile'),
});

// Without the scheme, every widget tap, notification click and deep link
// stops reaching the app at once, and the report is "nothing happens".
for (const { scheme } of protocolClaimed) {
  log.error(`macOS refused the ${scheme}: claim; deep links will not reach the app`);
}

if (debugPort) {
  // Printed rather than left implicit: attaching means finding the page target,
  // and the endpoint is the one thing a debugger client needs to be told.
  log.info(`Remote debugging on http://127.0.0.1:${debugPort} (targets at /json/list)`);
}

if (isDomActionsForced()) {
  // Named so a captured log says which driver the run used, not only what it did.
  log.warn('--force-dom-actions: direct writes disabled; actions drive the Calendar DOM');
}

/**
 * One Magical at a time.
 *
 * Every account's cookies and IndexedDB live under the shared userData path, and
 * Chromium takes an exclusive lock on each. A second instance does not fail
 * loudly — it comes up with the calendar half-working and a stream of LevelDB
 * LOCK errors, which is easy to mistake for a broken account. Running
 * `pnpm dev` while the installed app is open is the normal way to hit it.
 */
if (!app.requestSingleInstanceLock()) {
  log.warn('Single instance lock not acquired; quitting');
  app.quit();
}

let pendingProtocolUrl: string | null = null;

// macOS open-url event listener for magical:// links.
// Registered before whenReady so links that launch the app are not dropped.
app.on('open-url', (event, url) => {
  event.preventDefault();
  log.info('open-url received:', redactUrl(url));
  // The test is for the service, not the accounts: the launch pass has finished, so a link arriving
  // now builds its own window instead of waiting for a cold launch that already happened.
  if (app.isReady() && calendarService) {
    void dispatchProtocolUrl(url);
  } else {
    // Buffered raw: the dispatch converts, and the cold launch converts for the two readers
    // that need our own scheme first.
    pendingProtocolUrl = url;
  }
});

app.on('second-instance', (_event, argv) => {
  log.info('Second instance launched; focusing main window');
  const protocolUrl = argv.find(isIncomingLinkArg);
  if (protocolUrl && calendarService) {
    log.info('second-instance URL:', redactUrl(protocolUrl));
    // Not converted here: the dispatch does that, and doing it in both places logs a dropped
    // Google-scheme link twice.
    void dispatchProtocolUrl(protocolUrl);
  }
  if (!mainWindow) createWindow();
  else {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});

let mainWindow: BaseWindow | null = null;
let pendingHideReason: string | undefined;
let currentHiddenReason: string | undefined;
let findInPageController: FindInPageController | null = null;
let calendarService: CalendarService | null = null;
let accounts: AccountsManager | null = null;
let accountStore: AccountStore | null = null;
let menuBarManager: MenuBarManager | null = null;
let sidebarManager: SidebarManager | null = null;

const menuBarSettings: MenuBarSettings = { loadSettings, saveSetting };
const menuBarWidgetCache: MenuBarWidgetCache = {
  buildWidgetCache,
  writeWidgetCache,
  reloadNativeWidgets,
  appGroupContainerPath,
};

/**
 * Sends the stored filter state to both surfaces after either one changes it.
 *
 * The menu bar popover and the companion sidebar each hold their own `TrayModel`. Pushing only the surface that did not change
 * leaves the other's copy of the filter stale until something unrelated triggers a
 * redraw, which is why hiding a calendar in one place did not hide it in the other. The
 * filter is the hidden-calendar set plus the completed-task toggle, which the same menu
 * offers on both surfaces.
 */
function pushFilterStateToSurfaces(): void {
  // Filter-only updates first: both panes watch these values live, and neither should
  // wait for every event to be serialised before the tick moves.
  menuBarManager?.pushFilterUpdate();
  sidebarManager?.pushFilterState();
  // The settings window reads the same settings.
  pushSettingsToWindow();
  // The full payload still follows for the widget cache and the popover's event list;
  // it rides behind the filter rather than in front of it.
  setTimeout(() => menuBarManager?.pushUpdate(), 0);
}
/** Hides the main window with a reason the visibility log can name. */
function hideMainWindow(reason: string): void {
  if (!mainWindow) return;
  pendingHideReason = reason;
  mainWindow.hide();
}

/** Set before quitting, so the window being torn down is not rebuilt afterwards. */
let quitting = false;
/**
 * The window rebuild both apps share. It reads the handles below rather than capturing
 * them, so it survives a window being replaced.
 */
const windowRebuilder = new WindowRebuilder<AccountsManager>({
  window: () => mainWindow,
  manager: () => accounts,
  accountId: (manager) => manager.getActiveAccountId(),
  quitting: () => quitting,
  build: (accountId, bounds) => createWindow(accountId, { bounds }),
  log,
});

/** Magical's window handles, for the shared action policy. */
const windowActionTarget: WindowActionTarget<AccountsManager> = {
  getWindow: () => mainWindow,
  createWindow: (accountId, options) => createWindow(accountId, options),
  focusApp: () => app.focus({ steal: true }),
  getManager: () => accounts,
};

/**
 * Extracts a link to the selected event and pushes it to the toolbar.
 *
 * The empty string is what dims the Share item, so this runs on every selection change
 * rather than on click: the picker reads its items synchronously.
 */
function pushSelectedEventShare(): void {
  const link = accounts?.getSelectedEventLink() ?? '';
  setNativeToolbarShareUrl(link);
  setNativeToolbarItemEnabled('share', Boolean(link));
}

function applyMenu(): void {
  const list = currentAccounts();
  const menuAccounts = accountMenuAccounts(list, accounts?.getActiveAccountId());

  // Left off the menu entirely -- rather than disabled -- on a run that is not the
  // installed app: the item removes the install's own files, and a `--profile` or
  // demo run would be deleting another profile's accounts.
  const onRemoveAllData = canRemoveAllAppData() ? () => void removeAllAppDataAndQuit() : undefined;

  Menu.setApplicationMenu(
    buildAppMenu({
      ...menuAccounts,
      onSwitchAccount: (accountId) => {
        switchToMenuAccount(currentAccounts, accountId, accounts, (target) =>
          openWindowForAction(windowActionTarget, target),
        );
      },
      onOpenSettings: () =>
        openSettingsWindow(list, 'general', calendarService?.getEvents(), accountsNeedingSignIn()),
      onReload: () => reloadCalendar(),
      onGoBack: () => accounts?.goBack(),
      onGoForward: () => accounts?.goForward(),
      canGoBack: accounts?.canGoBack() ?? false,
      canGoForward: accounts?.canGoForward() ?? false,
      onNewEvent: () => handleNewEvent(),
      onImportFile: () => void handleImportFile(),
      onSubscribeFeed: () => void handleSubscribeFeedMenu(),
      onSetAsDefault: () => void promptSetAsDefault(mainWindow),
      onFindInPage: () => {
        findInPageController?.show();
      },
      onFindNext: () => {
        findInPageController?.findNext();
      },
      onFindPrevious: () => {
        findInPageController?.findPrevious();
      },
      onSearchCalendar: () => {
        handleSearch();
      },
      onSearch: () => handleSearch(),
      onCustomizeToolbar: () => runToolbarCustomization(),
      onToggleSidebar: () => sidebarManager?.toggleSidebar(),
      isEventSelected: Boolean(accounts?.getSelectedEventLink()),
      hasEventAppLink: Boolean(accounts?.getSelectedEventAppLink()),
      onCopyEventLink: () => {
        accounts?.copySelectedEventLink();
      },
      onShareEvent: () => {
        accounts?.shareSelectedEvent();
      },
      onCopyEventWebLink: () => {
        accounts?.copySelectedEventWebLink();
      },
      onCopyEventAppLink: () => {
        accounts?.copySelectedEventAppLink();
      },
      currentTheme: loadSettings().theme,
      onSetTheme: applyTheme,
      onRemoveAllData,
      onCollectDiagnostics: () => {
        void handleCollectDiagnostics(mainWindow, currentAccounts());
      },
      onRevealLogs: () => {
        const dir = logDirectory();
        // The directory exists only once something has been written to it, and
        // on a first run that may not have happened yet.
        fs.mkdirSync(dir, { recursive: true });
        syncExtensionLogs(dir);
        shell.openPath(dir).then((err) => {
          if (err) log.error('Could not open the log folder:', err);
        });
      },
    }),
  );
}

function applyTheme(theme: MagicalSettings['theme']): void {
  nativeTheme.themeSource = theme;
  saveSetting('theme', theme);
  // The View menu and the General tab write the same value, so whichever was
  // not used has to be told.
  pushSettingsToWindow();
  applyMenu();
}

/**
 * Settings edited in the settings window arrive one key at a time.
 *
 * Only keys the settings file declares are accepted, so a typo'd key cannot be written
 * into the file and persist forever.
 */
/**
 * Redraws the toolbar's account switcher.
 *
 * Each segment's dot is filled when invitations have arrived on that account and not yet
 * been dealt with. It is the only thing that says *where* something is waiting: the
 * dropdown lists the active account alone, and the Dock badge is one number for the app.
 */
/**
 * How each account's last calendar read went, as the surfaces outside the popover need
 * it.
 *
 * Held here rather than asked of `CalendarService` because the toolbar and the settings
 * window are redrawn on their own occasions — adding an account, switching account,
 * answering an invitation — and none of those is a poll. A map updated as the service
 * reports is readable at any of those moments; a getter would only be current at one.
 */
const accountHealth = new Map<string, SourceHealth>();

/** Accounts whose session has expired, which is the one failure the user can fix. */
function accountsNeedingSignIn(): Set<string> {
  const ids = new Set<string>();
  for (const [id, health] of accountHealth) if (health === 'signed-out') ids.add(id);
  return ids;
}

/**
 * Drops everything keyed by an account that has gone.
 *
 * The health map outlives the account it describes, and a calendar mute or a hidden
 * calendar names its account: an entry left behind is dead weight that would reappear if
 * the same account id were ever reused. They are the user's own choices, not caches, so
 * only entries naming a gone account are dropped.
 */
function forgetAccountSettings(live: ReadonlySet<string>): void {
  for (const id of [...accountHealth.keys()]) if (!live.has(id)) accountHealth.delete(id);

  const hidden = loadSettings().hiddenCalendars ?? [];
  const keptHidden = hidden
    .filter((ref) => live.has(ref.accountId))
    .map((ref) => ({
      accountId: ref.accountId,
      calendarId: canonicaliseCalendarId(ref.calendarId),
    }));
  if (
    keptHidden.length !== hidden.length ||
    JSON.stringify(keptHidden) !== JSON.stringify(hidden)
  ) {
    saveSetting('hiddenCalendars', keptHidden);
  }

  // A mute names `accountId|calendarId`; a bare calendar id is the older, account-wide
  // shape and is left alone because no account can be read out of it.
  const muted = loadSettings().disabledAlertCalendarIds ?? [];
  const keptMuted = muted.filter((entry) => {
    const sep = entry.indexOf('|');
    return sep < 0 ? true : live.has(entry.slice(0, sep));
  });
  if (keptMuted.length !== muted.length) saveSetting('disabledAlertCalendarIds', keptMuted);

  // Google's Start of the week is per Google account, so the remembered weekdays are keyed
  // by one. A removed account's entry would come back into play if its id were ever reused.
  const weekdays = loadSettings().firstWeekdayByAccount ?? {};
  const keptWeekdays = Object.fromEntries(
    Object.entries(weekdays).filter(([accountId]) => live.has(accountId)),
  );
  if (Object.keys(keptWeekdays).length !== Object.keys(weekdays).length) {
    saveSetting('firstWeekdayByAccount', keptWeekdays);
  }
}

function pushToolbarAccounts(): void {
  const manager = accounts;
  if (!manager) return;

  const arrivals = calendarService?.newArrivalsByAccount() ?? new Map<string, number>();
  const activeAccountId = manager.getActiveAccountId();
  const needsSignIn = accountsNeedingSignIn();
  updateNativeToolbarAccounts(
    manager.getAccounts().map((account) => ({
      ...account,
      unreadCount: arrivals.get(account.id) ?? 0,
      // An account a Focus has silenced entirely keeps its segment and loses the weight of
      // its dot; one the filter also blocks is greyed by AppKit and cannot be clicked. See
      // docs/magical/focus-filters.md#what-a-filter-silences.
      excludedByFocus: isAccountSilencedByFocus(account),
      disabledByFocus: isAccountDisabledByFocus(account, activeAccountId),
      // Drawn as a warning glyph in place of the dot, by `AccountSegmentedControl`. It
      // is the only thing in the main window that says an account has stopped reading,
      // and it says which one, which the sidebar cannot.
      needsAuth: needsSignIn.has(account.id),
    })),
    activeAccountId,
  );
}

function applySettingChange(key: string, value: unknown): void {
  const known = Object.keys(loadSettings()) as (keyof MagicalSettings)[];
  if (!known.includes(key as keyof MagicalSettings)) {
    log.warn(`Ignoring unknown setting ${key}`);
    return;
  }

  log.info(`Setting ${key} = ${String(value)}`);
  saveSetting(key as keyof MagicalSettings, value as never);
  // A change made in one surface has to reach the settings window, or
  // its toggle keeps the old value until the window is reopened. The window applies
  // this with events suppressed, so the echo cannot become a loop.
  pushSettingsToWindow();

  switch (key) {
    case 'theme':
      nativeTheme.themeSource = value as MagicalSettings['theme'];
      applyMenu();
      return;

    case 'launchAtLogin':
      applyLaunchAtLogin(Boolean(value));
      return;

    case 'transparentBackground':
      // The CSS is only half of it: the window's own vibrancy has to go too, or
      // switching transparency off leaves the material behind a page that now
      // covers it. Same pair Magimail sets.
      applyWindowTransparency(Boolean(value));
      accounts?.reinjectCss();
      sidebarManager?.setTransparency(Boolean(value), nativeTheme.shouldUseDarkColors);
      return;

    case 'hideSidebar':
      // Turning it on is a CSS re-inject. Turning it off is a reload, as in
      // Magimail: Google has laid the page out without the panel by then, and
      // removing the rule does not make it lay out again.
      if (value) accounts?.reinjectCss();
      else accounts?.reloadActive();
      return;

    case 'hideTasksTab':
      // Turning it on is a CSS re-inject. Turning it off is a reload, like the
      // sidebar: Google has laid the page out without the switcher by then, and
      // removing the rule does not make it lay out again. Hiding while the Tasks
      // page is on screen also routes back to the calendar, since the switcher
      // that would do it is now gone; see `leaveTasksRouteIfActive`.
      if (value) {
        accounts?.reinjectCss();
        accounts?.leaveTasksRouteIfActive();
      } else {
        accounts?.reloadActive();
      }
      return;

    case 'inactiveAccountSuspendMinutes':
      accounts?.setSuspendDelayMinutes(Number(value));
      return;

    case 'dockBadgeMode':
      calendarService?.applyBadgeSetting();
      return;

    case 'meetingAlertsEnabled':
    case 'meetingAlertLeadMinutes':
    case 'disabledAlertCalendarIds':
      // Re-arms the timers against the new lead or calendar filter, and polls straight
      // away so turning alerts back on does not wait for the next scheduled tick.
      calendarService?.applySettings();
      return;

    case 'showMenuBarIcon':
      if (value) {
        if (!menuBarManager) {
          menuBarManager = new MenuBarManager(
            () => mainWindow,
            () => accounts,
            () => calendarService,
            menuBarSettings,
            menuBarWidgetCache,
            (targetAccountId) => void handleNewEvent(targetAccountId, true),
            openSettingsFromMenuBar,
            openAppFromMenuBar,
            (query, accountId) => handleSearch(query, accountId),
          );
        }
        menuBarManager.onHiddenCalendarsChanged = pushFilterStateToSurfaces;
        menuBarManager.onShowCompletedTasksChanged = pushFilterStateToSurfaces;
        menuBarManager.onShowDeclinedEventsChanged = pushFilterStateToSurfaces;
        menuBarManager.createTray();
        if (accounts) menuBarManager.updateAccounts(accounts.getAccounts());
        if (calendarService) menuBarManager.updateEvents(calendarService.getEvents());
      } else {
        menuBarManager?.destroyTray();
      }
      return;

    case 'menuBarDisplayMode':
    case 'showMenuBarAccountColor':
    case 'isCalendarCollapsed':
      menuBarManager?.pushUpdate();
      return;

    case 'showCompletedTasks':
    case 'showDeclinedEvents':
      pushFilterStateToSurfaces();
      return;
  }
}

/** Opaque means no vibrancy at all, not vibrancy hidden behind an opaque page. */
function applyWindowTransparency(transparent: boolean): void {
  if (!mainWindow) return;

  if (transparent) {
    mainWindow.setVibrancy('sidebar');
    mainWindow.setBackgroundColor('#00000000');
  } else {
    mainWindow.setVibrancy(null);
    mainWindow.setBackgroundColor(getGoogleSurfaceColor(nativeTheme.shouldUseDarkColors));
  }
}

/**
 * The account store, owned by main for the life of the process.
 *
 * Created lazily so an early launch-link reader still finds one, and always before the
 * first window. Surfaces that outlive the window read this rather than `accounts`.
 */
function getAccountStore(): AccountStore {
  accountStore ??= new AccountStore();
  return accountStore;
}

/** The configured accounts, from the long-lived store rather than the window. */
function currentAccounts(): CalendarAccount[] {
  return getAccountStore().list();
}

function accountSurfacesContext(): AccountSurfacesContext {
  return {
    store: getAccountStore(),
    manager: () => accounts,
    loadLastActiveAccountId: () => loadSettings().lastActiveAccountId,
    saveLastActiveAccountId: (accountId) => saveSetting('lastActiveAccountId', accountId),
    hooks: {
      forgetAccountSettings: (liveIds) => forgetAccountSettings(liveIds),
      forgetCalendarAccount: (accountId) => calendarService?.forgetAccount(accountId),
      clearAccountPartition: (account) => {
        // The account id is never reused, so its partition never signs in again. Clearing
        // removes the credential now; the directory itself is swept on the next launch.
        const ses = session.fromPartition(account.partition);
        void ses.clearStorageData().catch((err) => {
          log.warn(`Could not clear the session for the removed account ${account.id}:`, err);
        });
        void ses.clearCache().catch(() => {});
      },
      updateMenuBarAccounts: (list) => menuBarManager?.updateAccounts(list),
      updateSidebarAccounts: (list) => sidebarManager?.updateAccounts(list),
      // An account that was just removed has to take its poller and its cached events with
      // it, or the agenda keeps drawing a diary whose filter row no longer exists. Cheap
      // when nothing changed, and it runs the prune that `syncPollers` owns.
      syncPollers: () => calendarService?.syncPollers(),
      pushAccountsToSettings: (list) =>
        pushAccountsToSettings(list, calendarService?.getEvents(), accountsNeedingSignIn()),
      applyMenu,
      updateDockBadge,
    },
  };
}

/** Paints the dock badge reported by the calendar service through the account surface owner. */
function handleDockBadgeChanged(count: number): void {
  publishDockBadge(accountSurfacesContext(), count);
}

/**
 * App-lifetime work when configured accounts change.
 *
 * Attached once to the store, not to a window's manager: the menu bar, alert service and
 * Settings window keep running after the main window closes.
 */
function handleAccountStoreChange(change: AccountChange): void {
  applyAccountStoreChange(change, accountSurfacesContext());
}

/**
 * The direct `sync.sync` writes, built here rather than in `AccountsManager` so they outlive the
 * window.
 */
const directActions = new SyncCalendarActionDriver({
  getAccountContext: (accountId) => {
    const account = currentAccounts().find((a) => a.id === accountId);
    if (!account) return undefined;
    return {
      id: account.id,
      partition: account.partition,
      gaiaId: account.gaiaId,
      apiKey: account.apiKey,
      email: account.email,
    };
  },
});

/**
 * Makes sure a window exists for a link, without bringing it forward.
 *
 * Reveal and navigate raise it themselves. An answering or deleting link does not, because it runs
 * through the drivers a banner uses.
 */
function ensureWindowForLink(accountId?: AccountId): void {
  openWindowForAction(windowActionTarget, accountId, { show: false });
}

/** Opens settings, building the window its account list comes from. */
function openSettingsFromMenuBar(): void {
  if (!accounts) createWindow();
  if (!accounts) return;
  openSettingsWindow(
    currentAccounts(),
    'general',
    calendarService?.getEvents(),
    accountsNeedingSignIn(),
  );
}

/** Brings the window up, on the account the menu bar named. */
function openAppFromMenuBar(accountId?: AccountId): void {
  void openWindowForAction(windowActionTarget, accountId);
}

/**
 * Meeting alerts, and the polling that feeds them.
 *
 * Constructed once the window exists: the reveal and navigate callbacks it is given drive
 * an account's view, and there is none before `createWindow`. The direct RSVP write is
 * deliberately built outside it, so answering a banner survives the window closing.
 */
function startCalendarService(): void {
  if (!accounts) return;

  calendarService = new CalendarService(
    loadSettings,
    (url, account) => openExternalUrl(url, account),
    currentAccounts,
    (accountId, url) => {
      accounts?.openInAccount(accountId, url);
      app.focus({ steal: true });
      mainWindow?.show();
      mainWindow?.focus();
    },
    // Triage: none of these raises the window, and `routeAcrossWindow` holds the rule for all three.
    (accountId, eid, response, startTime, timing) =>
      routeAcrossWindow({
        window: () =>
          accounts ? accounts.performRsvp(accountId, eid, response, startTime, timing) : null,
        direct: () =>
          directActions.performRsvp(undefined, accountId, eid, response, startTime, timing),
        openWindow: () =>
          openWindowForAction(windowActionTarget, accountId, { show: false })?.performRsvp(
            accountId,
            eid,
            response,
            startTime,
            timing,
          ) ?? Promise.resolve('failed'),
      }),
    // Following a link is a request to look at something, so this one raises the window,
    // unlike an RSVP. It does so *before* revealing rather than after: a background view
    // is not laid out at the size its own rects describe, so a click computed against it
    // lands outside the viewport.
    async (accountId, eid, at) => {
      accounts?.switchAccount(accountId, at);
      app.focus({ steal: true });
      mainWindow?.show();
      mainWindow?.focus();

      return (await accounts?.revealEvent(accountId, eid, at)) ?? 'failed';
    },
    // How each account's last read went, which is where the popover's offline, sign-in
    // and last-synced banners come from. Without it a signed-out account draws an agenda
    // that has simply stopped moving.
    (accountId, health, lastSuccessfulReadAt) => {
      const previous = accountHealth.get(accountId);
      accountHealth.set(accountId, health);
      menuBarManager?.setAccountHealth(accountId, health, lastSuccessfulReadAt);
      // A poll that succeeds after an outage is proof the network is back. The offline
      // page retries itself on the renderer's own `online` event, which is faster; this
      // is the backstop for when that event does not arrive, and it reloads the page the
      // user was actually on rather than leaving a dead view behind.
      if (previous === 'offline' && health === 'ok') {
        accounts?.handleNetworkStatusChange(true);
      }
      // The toolbar and the settings window only carry the signed-out state, so redraw
      // them when that is what changed rather than on every poll.
      if ((previous === 'signed-out') !== (health === 'signed-out')) {
        pushToolbarAccounts();
        pushAccountsToSettings(
          currentAccounts(),
          calendarService?.getEvents(),
          accountsNeedingSignIn(),
        );
      }
    },
    // Deleting and completing take the same route as an RSVP.
    (accountId, eid, startTime, isTask) =>
      routeAcrossWindow({
        window: () => (accounts ? accounts.deleteEvent(accountId, eid, startTime, isTask) : null),
        direct: () => directActions.deleteEvent(undefined, accountId, eid, startTime, isTask),
        openWindow: () =>
          openWindowForAction(windowActionTarget, accountId, { show: false })?.deleteEvent(
            accountId,
            eid,
            startTime,
            isTask,
          ) ?? Promise.resolve('failed'),
      }),
    (accountId, eid, startTime, completed) =>
      routeAcrossWindow({
        window: () =>
          accounts ? accounts.setTaskCompleted(accountId, eid, startTime, completed) : null,
        direct: () =>
          directActions.setTaskCompleted(undefined, accountId, eid, startTime, completed),
        openWindow: () =>
          openWindowForAction(windowActionTarget, accountId, { show: false })?.setTaskCompleted(
            accountId,
            eid,
            startTime,
            completed,
          ) ?? Promise.resolve('failed'),
      }),
    // A link asks to look at something, so a closed window is opened for it rather than the
    // link dropped. The account is named so the view that loads is the one the link is
    // about, and the lookup a link does next resolves against the manager this builds.
    (accountId) => ensureWindowForLink(accountId),
    (accountId, eid) => accounts?.editEventInWindow(accountId, eid) ?? false,
    // The window a failed link or join's dialog attaches to. Read per failure rather than
    // captured, because a link can arrive before the window exists and one that arrives after
    // it has closed must still show its dialog.
    () => mainWindow,
  );

  calendarService.onEventsUpdated = (events) => {
    menuBarManager?.updateEvents(events);
    sidebarManager?.updateEvents(events);
    pushCalendarsToSettings(currentAccounts(), events);
  };
  const cachedEvents = calendarService.getEvents();
  if (cachedEvents.size > 0) {
    menuBarManager?.updateEvents(cachedEvents);
    sidebarManager?.updateEvents(cachedEvents);
  }

  calendarService.onDockBadgeChanged = handleDockBadgeChanged;
  calendarService.setActiveAccount(accounts.getActiveAccountId());
  calendarService.onInvitesChanged = () => {
    pushToolbarAccounts();
    // The tray carries each account's outstanding count too, and answering from a banner
    // has to move it straight away rather than at the next poll.
    menuBarManager?.pushUpdate();
  };
  calendarService.start();
}

/**
 * The Settings window's events: the edits it posts and the account actions its tabs raise.
 *
 * The window outlives the main one and holds only what the last push carried, so a change
 * made with no window open has to be saved here. Configuration changes go to the store;
 * only actions that need a view ask the window's manager.
 */
function handleSettingsEvent(method: string, params: Record<string, unknown>): void {
  if (method === 'settings.changed') {
    if (params.key === 'collectDiagnostics') {
      void handleCollectDiagnostics(mainWindow, currentAccounts());
      return;
    }
    if (params.key === 'claimDefaultReader') {
      // Settings → General, the row's button. The row is redrawn from the push below rather
      // than assuming the claim took.
      const claimed = claimDefaultReader();
      log.info(`Claiming webcal: and ical: from Settings: ${claimed ? 'ok' : 'refused'}`);
      pushDefaultReaderState();
      return;
    }
    applySettingChange(String(params.key), params.value);
    return;
  }

  const store = getAccountStore();
  const manager = accounts;

  switch (method) {
    case 'account.resetSession': {
      // Settings → Accounts on the account selected in its list, which is not
      // necessarily the one on screen, so the id travels with the event.
      const accountId = parseAccountOrLog(params.accountId, 'account.resetSession');
      if (accountId) {
        if (manager) {
          void manager.resetSession(accountId).catch((err: unknown) => {
            log.warn(`Could not reset the session for ${accountId}:`, err);
          });
        } else {
          // Clearing a partition needs no window; the Settings window outlives it.
          const account = store.get(accountId);
          if (account) {
            void clearAccountSession(account).catch((err: unknown) => {
              log.warn(`Could not reset the session for ${account.id}:`, err);
            });
          }
        }
      }
      break;
    }

    case 'account.add': {
      const name = typeof params.name === 'string' ? params.name : undefined;
      const color = typeof params.color === 'string' ? params.color : undefined;
      if (manager) {
        manager.addAccount(name, color);
      } else {
        const account = createAccount(name?.trim() || 'New Account', store.list());
        if (color) account.color = color;
        store.add(account);
      }
      break;
    }

    case 'account.remove': {
      // No confirmation here: the settings window's own list is where removing
      // a row is the obvious, reversible-looking gesture, and it is the
      // surface the user went to in order to manage accounts.
      const accountId = parseAccountOrLog(params.accountId, 'account.remove');
      if (!accountId) break;
      if (manager) manager.removeAccount(accountId);
      else if (store.list().length > 1) store.remove(accountId);
      break;
    }

    case 'account.update': {
      const accountId = parseAccountOrLog(params.accountId, 'account.update');
      if (accountId) {
        store.update(accountId, (account) => {
          const name = typeof params.name === 'string' ? params.name.trim() : undefined;
          if (name) account.name = name;
          if (typeof params.color === 'string' && params.color) account.color = params.color;
          if (params.browserProfile !== undefined) {
            account.browserProfile = params.browserProfile as string;
          }
        });
      }
      break;
    }

    // Settings → Accounts, on a row whose session has expired. Switching to the account
    // builds its view and lands on Google's sign-in page, which is the only place the
    // user can actually fix it.
    case 'account.signIn': {
      const accountId = parseAccountOrLog(params.accountId, 'account.signIn');
      if (!accountId) break;
      if (!accounts) createWindow(accountId);
      if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
      }
      app.focus({ steal: true });
      accounts?.switchAccount(accountId);
      pushToolbarAccounts();
      break;
    }

    case 'account.reorder': {
      if (Array.isArray(params.accountIds)) {
        const accountIds = params.accountIds
          .map((id) => parseAccountId(id))
          .filter((id): id is AccountId => id !== undefined);
        const invalid = params.accountIds.length - accountIds.length;
        if (invalid > 0) {
          log.warn(`Dropping account.reorder: ${invalid} invalid account id(s)`);
        } else {
          store.reorder(accountIds);
        }
      }
      break;
    }
  }
}

/**
 * Routes a `magical://` link to the appropriate handler (search, widgets, or events/dates).
 *
 */
async function dispatchProtocolUrl(rawUrl: string): Promise<void> {
  // A link on Google Calendar's own scheme is read as the route that opens the same thing,
  // so nothing below has to know which scheme it arrived on.
  const url = incomingLink(rawUrl);
  let matched = false;
  try {
    const parsed = new URL(url);
    matched = await routeIncomingLink(url, parsed);
  } catch {
    // A URL that will not parse has no route to match, so `matched` stays false and the link
    // is reported below rather than acted on.
  }

  if (matched) return;
  // A link that reached here from `open-url`, argv or a `webcal:` clicked elsewhere came from
  // outside the app, which is what decides whether a failure is worth a dialog.
  calendarService?.openDeepLink(url);
}

/**
 * Answers one incoming link, and says whether a route claimed it.
 *
 * The window is raised by the handler a route reached, never here, so a link this build does
 * not serve leaves the app where the user left it rather than coming forward onto a calendar
 * it is not going to move.
 */
export async function routeIncomingLink(url: string, parsed: URL): Promise<boolean> {
  if (parsed.protocol === 'webcal:' || parsed.protocol === 'ical:') {
    await handleWebcalSubscription(url);
    return true;
  }
  if (parsed.protocol !== `${MAGICAL_PROTOCOL}:`) return false;

  if (parsed.hostname === 'subscribe' || parsed.hostname === 'webcal') {
    const sub = parseSubscriptionLink(url);
    if (sub) {
      await handleWebcalSubscription(sub.feedUrl, sub.accountId);
      return true;
    }
    return false;
  }

  if (parsed.hostname === 'import' || parsed.hostname === 'ics') {
    const imp = parseImportLink(url);
    if (
      imp &&
      path.isAbsolute(imp.filePath) &&
      path.extname(imp.filePath).toLowerCase() === '.ics'
    ) {
      await handleIcsFile(imp.filePath, imp.accountId);
      return true;
    }
    return false;
  }

  if (parsed.hostname === 'search') {
    const query = parsed.searchParams.get('q') || parsed.searchParams.get('query') || '';
    const targetAccountId = linkAccountId(parsed);
    handleSearch(query, targetAccountId);
    return true;
  }

  if (parsed.hostname === 'join') {
    const accountId = linkAccountId(parsed);
    const eventId = parsed.searchParams.get('event') || '';
    if (!eventId || !accountId) {
      log.warn('Dropping a magical://join link without an account or event');
      return false;
    }
    handleJoinEvent(accountId, eventId);
    return true;
  }

  if (parsed.hostname === 'create') {
    const templateUrl = eventTemplateUrl(parsed);
    const title = parsed.searchParams.get('text') || undefined;
    const popoutParam = parsed.searchParams.get('popout');
    const popout = createPopoutDefault(popoutParam);
    if (popoutParam !== null && !parsePopout(popoutParam, true).recognised) {
      log.warn(`Ignoring unknown popout value on ${parsed.hostname}: ${popoutParam}`);
    }
    void handleNewEvent(linkAccountId(parsed), true, templateUrl ?? undefined, title, popout);
    return true;
  }

  if (parsed.hostname === 'tasks') {
    handleTasks(linkAccountId(parsed));
    return true;
  }

  if (parsed.hostname === 'open') {
    handleOpen(linkAccountId(parsed));
    return true;
  }

  if (parsed.hostname === 'navigate') {
    const targetUrl = parsed.searchParams.get('url');
    const targetAccountId = linkAccountId(parsed);
    if (targetUrl && isAllowedCalendarNavigationUrl(targetUrl)) {
      handleNavigate(targetUrl, targetAccountId);
      return true;
    }
    return false;
  }

  if (parsed.hostname !== 'event') return false;

  if (!accounts) createWindow();
  const manager = accounts;
  const targetAccountParam = parsed.searchParams.get('account');
  let targetAccount =
    targetAccountParam && manager
      ? findAccountByIdOrEmail(manager.getAccounts(), targetAccountParam)
      : undefined;

  // A link that names no account still names one: the second half of an `eid` is the
  // calendar the event sits on, and a `googlecalendar://event` link from a phone
  // carries that instead of an `account`, along with the `ctok` it was made in.
  const eid = parsed.searchParams.get('eid');
  if (!targetAccount && manager && eid) {
    targetAccount = accountForEid(
      eid,
      manager.getAccounts(),
      manager.getActiveAccountId(),
      parsed.searchParams.get('ctok') || undefined,
    );
  }

  if (!targetAccount && manager) {
    const accts = manager.getAccounts();
    if (accts.length > 1) {
      const chosen = await chooseEventAccount(manager, {
        title: uiString('dialog.openEventAccount.title'),
        message: uiString('dialog.openEventAccount.message'),
        detail: uiString('dialog.openEventAccount.detail'),
        parentWindow: mainWindow,
        forceAsk: true,
      });
      // The picker is this route's answer, so a cancelled prompt has not missed: falling
      // through would re-resolve the account and open the event in the active one, which is
      // the account the user just declined.
      if (!chosen) return true;
      targetAccount = chosen;
    } else {
      targetAccount = manager.getActiveAccount();
    }
  }

  if (!targetAccount) return false;
  parsed.searchParams.set('account', targetAccount.id);
  calendarService?.openDeepLink(parsed.toString());
  return true;
}

/**
 * The account a named link or action resolves to.
 *
 * An id or address that names no configured account resolves to nothing: substituting the
 * active account would act in an account the caller did not name. An action that named no
 * account at all still falls back to the active one.
 */
function resolveTargetAccount(
  manager: AccountsManager,
  targetAccountId?: AccountId,
): CalendarAccount | undefined {
  if (!targetAccountId) return manager.getActiveAccount();
  const account = findAccountByIdOrEmail(manager.getAccounts(), targetAccountId);
  if (!account) log.warn(`Named account ${targetAccountId} is not configured`);
  return account;
}

/**
 * Joins the call on a cached event, from a widget's `magical://join` link.
 *
 * Through `CalendarService.joinCall` so the account's browser profile, the native client and
 * the refusal behave as they do from the tray. The widget cannot reach this path itself,
 * which is why its Join is a link into the app rather than a raw meeting URL.
 */
function handleJoinEvent(accountId: AccountId, eventId: string): void {
  const event = calendarService?.findEvent(accountId, eventId);
  const url = event?.conferenceUrl;
  if (!url) {
    log.warn(`No cached call to join on account ${accountId || 'none'}`);
    return;
  }
  void calendarService?.joinCall(url, accountId);
}

async function handleNewEvent(
  targetAccountId?: AccountId,
  external = false,
  templateUrl?: string,
  eventTitle?: string,
  popout = true,
): Promise<void> {
  // The menu bar and the widget have no window behind them, and the accounts come from one.
  if (!accounts) createWindow();
  const manager = accounts;
  if (!manager) return;

  const detail = eventTitle
    ? uiString('dialog.eventAccount.templateDetail', { title: eventTitle })
    : undefined;

  const named = targetAccountId
    ? findAccountByIdOrEmail(manager.getAccounts(), targetAccountId)
    : undefined;
  if (targetAccountId && !named) {
    log.warn(`Named account ${targetAccountId} is not configured`);
    return;
  }
  const account =
    named ??
    (await chooseEventAccount(manager, {
      parentWindow: mainWindow,
      fromMainWindow: !external,
      forceAsk: external && !targetAccountId && Boolean(templateUrl),
      detail,
    }));
  if (!account) return;

  if (account.id !== manager.getActiveAccountId()) {
    manager.switchAccount(account.id);
    pushToolbarAccounts();
    applyMenu();
  }

  if (templateUrl && !popout) {
    manager.openInAccount(account.id, templateUrl);
    return;
  }

  // A link or a widget asks for an event to be written, not for the account's view to move
  // to its Create form, so it opens the editor in a window. Magimail's compose link answers
  // the same way. The menu's New Event still opens the editor in place.
  if (external && popout) {
    if (templateUrl) {
      manager.openNewEventInWindow(account.id, templateUrl);
    } else {
      manager.editEventInWindow(account.id);
    }
    return;
  }

  await manager.triggerCalendarAction('createEvent', account.id);
}

/**
 * Google's add-to-calendar form, rebuilt from the fields we pass through a deep link.
 *
 * Loading it in the account's view lets Google's own editor prefill the event, so the
 * title, time, details and location survive without scripting the form.
 */
function eventTemplateUrl(link: URL): string | null {
  if (!link.searchParams.get('text') && !link.searchParams.get('dates')) return null;

  const fields = new URLSearchParams({ action: 'TEMPLATE' });
  for (const key of ['text', 'dates', 'details', 'location', 'ctz', 'trp', 'crm', 'add']) {
    const value = link.searchParams.get(key);
    if (value) fields.set(key, value);
  }
  return `https://calendar.google.com/calendar/render?${fields.toString()}`;
}

/** Opens the full-screen Tasks route for an account, which is a Calendar route. */
function handleTasks(targetAccountId?: AccountId): void {
  if (!accounts) createWindow();
  const manager = accounts;
  if (!manager) return;

  const account = resolveTargetAccount(manager, targetAccountId);
  if (!account) return;

  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }

  manager.openInAccount(account.id, 'https://calendar.google.com/calendar/u/0/r/tasks');
}

/** Focuses the main window and optionally switches to the specified account. */
function handleOpen(targetAccountId?: AccountId): void {
  if (!accounts) createWindow();
  const manager = accounts;
  if (!manager) return;

  const named = targetAccountId
    ? findAccountByIdOrEmail(manager.getAccounts(), targetAccountId)
    : undefined;
  if (targetAccountId && !named) log.warn(`Named account ${targetAccountId} is not configured`);
  if (named && named.id !== manager.getActiveAccountId()) {
    manager.switchAccount(named.id);
    pushToolbarAccounts();
    applyMenu();
  }

  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
}

/** Navigates the target account's view to an arbitrary Google Calendar or Tasks URL. */
function handleNavigate(targetUrl: string, targetAccountId?: AccountId): void {
  if (!accounts) createWindow();
  const manager = accounts;
  if (!manager) return;

  const account = resolveTargetAccount(manager, targetAccountId);
  if (!account) return;

  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }

  manager.openInAccount(account.id, targetUrl);
}

/**
 * The toolbar's New Task, and the Tasks page's own capture.
 *
 * Always the account on screen. The account picker is for an entry point that arrives
 * from outside the window — a deep link or a widget — where there is no active account
 * to stand in for an answer. The toolbar is inside the window, so it captures for the
 * account the user is already looking at; `addEventAccountPicker` names events, and
 * asking for a task there would put a dialog in the middle of an instant capture.
 */
async function handleNewTask(targetAccountId?: AccountId): Promise<void> {
  // Same reason as `handleNewEvent`: the manager comes from the window.
  if (!accounts) createWindow();
  const manager = accounts;
  if (!manager) return;

  const account = resolveTargetAccount(manager, targetAccountId);
  if (!account) return;

  if (account.id !== manager.getActiveAccountId()) {
    manager.switchAccount(account.id);
    pushToolbarAccounts();
    applyMenu();
  }

  await manager.triggerNewTask(account.id);
}

/**
 * File → Import Calendar File…
 *
 * The same import a double-clicked file gets, for when Magical is already open and the
 * file is not in front of the user. Opening the picker is all this adds.
 */
async function handleImportFile(): Promise<void> {
  const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  const options = {
    title: uiString('dialog.importFile.title'),
    buttonLabel: uiString('dialog.importFile.button'),
    // `openFile` alone, and one at a time: each file is a separate question about which
    // account it belongs in, and a picker that allowed several would ask it repeatedly.
    properties: ['openFile' as const],
    filters: [{ name: uiString('dialog.importFile.filterName'), extensions: ['ics'] }],
  };

  const { canceled, filePaths } = parent
    ? await dialog.showOpenDialog(parent, options)
    : await dialog.showOpenDialog(options);

  if (canceled || filePaths.length === 0) return;
  await handleIcsFile(filePaths[0]);
}

/**
 * File → Subscribe to Calendar Feed… (⌥⌘S)
 *
 * If the clipboard contains a calendar feed URL (webcal://, ical://, or http(s)://),
 * offers to subscribe to it directly in the background. Otherwise, or if the user asks
 * to review the page, reveals Google Calendar's "From URL" settings pane.
 */
async function handleSubscribeFeedMenu(): Promise<void> {
  if (!accounts) createWindow();
  const manager = accounts;
  if (!manager) return;

  const clip = (await clipboard.readText()).trim();
  const looksLikeFeed =
    /^(webcal|ical|https?):\/\/[^\s]+$/i.test(clip) &&
    (clip.includes('.ics') || /^(webcal|ical):/i.test(clip) || /calendar|feed/i.test(clip));

  const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;

  if (looksLikeFeed) {
    const options = {
      type: 'question' as const,
      buttons: [
        uiString('dialog.webcal.menu.subscribe'),
        uiString('dialog.webcal.menu.openPane'),
        uiString('dialog.cancel'),
      ],
      defaultId: 0,
      cancelId: 2,
      title: uiString('dialog.webcal.menu.title'),
      message: uiString('dialog.webcal.menu.clipboardMessage'),
      detail: uiString('dialog.webcal.menu.clipboardDetail', { url: clip }),
    };

    const { response } = parent
      ? await dialog.showMessageBox(parent, options)
      : await dialog.showMessageBox(options);

    if (response === 0) {
      await handleWebcalSubscription(clip);
      return;
    }
    if (response !== 1) {
      return;
    }
  }

  const account = await chooseEventAccount(manager, {
    title: uiString('dialog.webcal.chooseAccount.title'),
    message: uiString('dialog.webcal.chooseAccount.message'),
    parentWindow: mainWindow,
    fromMainWindow: true,
  });
  if (!account) return;

  await manager.revealWebcalPane(account.id, looksLikeFeed ? clip : '');
}

/**
 * Imports one `.ics` file, whether it was double-clicked or chosen from the File menu.
 *
 * The account is always asked for when there is more than one, and never stands in from
 * the active account the way File → New Event allows: the file arrives from Finder or
 * Mail, with no account on screen to have been the one meant.
 */
async function handleIcsFile(filePath: string, targetAccountId?: AccountId): Promise<void> {
  // A double-clicked file arrives with no window; the picker and the import need one.
  if (!accounts) createWindow();
  const manager = accounts;
  if (!manager) return;

  const text = readIcsFile(filePath);
  if (text === null) {
    await dialog.showMessageBox({
      type: 'error',
      message: uiString('dialog.ics.unreadable.message'),
      detail: uiString('dialog.ics.unreadable.detail', { file: path.basename(filePath) }),
    });
    return;
  }

  const summary = summariseIcs(text);
  const described = describeIcs(summary, path.basename(filePath));
  log.info(`Opened an .ics holding ${summary.eventCount} event(s)`);

  let account: CalendarAccount | null | undefined =
    targetAccountId && manager
      ? findAccountByIdOrEmail(manager.getAccounts(), targetAccountId)
      : undefined;
  if (targetAccountId && !account) {
    log.warn(`Named account ${targetAccountId} is not configured`);
    return;
  }

  if (!account) {
    account = await chooseEventAccount(manager, {
      title: uiString('dialog.ics.chooseAccount.title'),
      message: uiString('dialog.ics.chooseAccount.message'),
      detail: described,
      parentWindow: mainWindow,
      // A file arrives from outside the window with no account to have been the one
      // meant, so this asks whatever the picker setting says.
      forceAsk: true,
    });
  }
  if (!account) return;

  const outcome = await manager.importIcsFile(account.id, filePath);
  await reportImport(outcome, account.id, account.name, summary.title);
}

/**
 * Subscribes to an incoming webcal:// or ical:// feed URL through Google Calendar's From URL pane.
 */
async function handleWebcalSubscription(
  rawFeedUrl: string,
  targetAccountId?: AccountId,
): Promise<void> {
  if (!accounts) createWindow();
  const manager = accounts;
  if (!manager) return;

  const parsed = parseSubscriptionLink(rawFeedUrl);
  const feedUrl = parsed ? parsed.feedUrl : normalizeFeedUrl(rawFeedUrl);
  const resolvedAccountId = targetAccountId ?? parsed?.accountId;

  let feedHost: string;
  try {
    const parsedFeed = new URL(feedUrl);
    if (parsedFeed.protocol !== 'http:' && parsedFeed.protocol !== 'https:') {
      log.warn(`Ignoring feed URL with unsupported protocol: ${parsedFeed.protocol}`);
      return;
    }
    feedHost = parsedFeed.hostname;
  } catch {
    log.warn(`Ignoring unparseable feed URL: ${redactUrl(feedUrl)}`);
    return;
  }
  log.info(`Subscribing to calendar feed: ${redactUrl(feedUrl)}`);

  let account: CalendarAccount | null | undefined =
    resolvedAccountId && manager
      ? findAccountByIdOrEmail(manager.getAccounts(), resolvedAccountId)
      : undefined;
  if (resolvedAccountId && !account) {
    log.warn(`Named account ${resolvedAccountId} is not configured`);
    return;
  }

  if (!account) {
    const accts = manager.getAccounts();
    if (accts.length > 1) {
      account = await chooseEventAccount(manager, {
        title: uiString('dialog.webcal.chooseAccount.title'),
        message: uiString('dialog.webcal.chooseAccount.message'),
        detail: feedHost,
        parentWindow: mainWindow,
        forceAsk: true,
      });
    } else {
      account = manager.getActiveAccount();
    }
  }
  if (!account) return;

  const outcome = await manager.subscribeWebcal(account.id, feedUrl);
  await reportWebcalSubscription(outcome, account.id, account.name, feedHost);
}

/**
 * Tells the user what happened to the feed subscription they requested.
 */
async function reportWebcalSubscription(
  outcome: WebcalSubscriptionOutcome,
  accountId: AccountId,
  accountName: string,
  feedHost: string,
): Promise<void> {
  if (outcome.kind === 'subscribed') {
    dispatchNotice({
      key: `magical.webcal.${Date.now()}`,
      accountId,
      title: uiString('dialog.webcal.subscribed.title'),
      subtitle: accountName,
      body: feedHost
        ? `${feedHost} · ${uiString('dialog.webcal.subscribed.body')}`
        : uiString('dialog.webcal.subscribed.body'),
    });
    return;
  }

  if (outcome.kind === 'rejected') {
    await dialog.showMessageBox({
      type: 'warning',
      message: uiString('dialog.webcal.rejected.message'),
      detail: outcome.reason ?? uiString('dialog.webcal.rejected.detail'),
    });
    return;
  }

  await dialog.showMessageBox({
    type: 'info',
    message: uiString('dialog.webcal.finish.message'),
    detail: uiString('dialog.webcal.finish.detail', {
      reason: outcome.reason,
      account: accountName,
    }),
  });
}

/**
 * Tells the user what happened to the file they opened.
 *
 * A success is a banner, because the import is finished and there is nothing to decide.
 * Everything else is an alert: an unconfirmed import has left Google's own pane on
 * screen waiting for one click, and the user has to be told that is what they are
 * looking at.
 */
async function reportImport(
  outcome: IcsImportOutcome,
  accountId: AccountId,
  accountName: string,
  title?: string,
): Promise<void> {
  if (outcome.kind === 'imported') {
    const what =
      outcome.imported === 1
        ? (title ?? uiString('notification.import.oneEvent'))
        : uiString('notification.import.events', {
            imported: outcome.imported,
            total: outcome.total,
          });
    dispatchNotice({
      key: `magical.import.${Date.now()}`,
      accountId,
      title: uiString('dialog.ics.imported.title'),
      subtitle: accountName,
      body: what,
    });
    return;
  }

  if (outcome.kind === 'rejected') {
    await dialog.showMessageBox({
      type: 'warning',
      message: uiString('dialog.ics.rejected.message'),
      detail: outcome.message ?? uiString('dialog.ics.rejected.detail'),
    });
    return;
  }

  await dialog.showMessageBox({
    type: 'info',
    message: uiString('dialog.ics.finish.message'),
    detail: uiString('dialog.ics.finish.detail', {
      reason: outcome.reason,
      account: accountName,
    }),
  });
}

function handleSearch(query?: string, accountId?: AccountId): void {
  if (!mainWindow) {
    createWindow();
  }

  const manager = accounts;
  if (!manager) return;

  if (accountId) {
    const target = resolveTargetAccount(manager, accountId);
    if (!target) return;
    if (target.id !== manager.getActiveAccountId()) manager.switchAccount(target.id);
  }

  if (mainWindow) {
    app.focus({ steal: true });
    mainWindow.show();
    mainWindow.focus();
  }

  const trimmed = query?.trim();
  if (trimmed) {
    const activeView = manager.getActiveView();
    if (activeView && viewIsAlive(activeView)) {
      activeView.webContents.loadURL(
        `${CALENDAR_BASE_URL}/calendar/r/search?q=${encodeURIComponent(trimmed)}`,
      );
      activeView.webContents.focus();
    }
  } else {
    void manager.triggerCalendarAction('search');
    const activeView = manager.getActiveView();
    if (activeView && viewIsAlive(activeView)) {
      activeView.webContents.focus();
    }
  }
}

function weekdayName(weekday: number): string {
  return new Intl.DateTimeFormat(app.getLocale() || 'en', {
    weekday: 'long',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(2023, 0, 1 + (weekday - 1))));
}

/** Warns when switching the date lock on cannot make weekly views line up. */
function maybeWarnDateLockWeekdayMismatch(manager: AccountsManager): void {
  const mismatch = manager.dateLockWeekdayMismatch();
  if (!mismatch) return;
  const accounts = [
    `${mismatch.activeAccountName}: ${weekdayName(mismatch.activeFirstWeekday)}`,
    ...mismatch.others.map((other) => `${other.accountName}: ${weekdayName(other.firstWeekday)}`),
  ].join('\n');
  const options = {
    type: 'warning' as const,
    buttons: [uiString('dialog.ok')],
    defaultId: 0,
    title: uiString('dialog.dateLockWeekday.title'),
    message: uiString('dialog.dateLockWeekday.message'),
    detail: uiString('dialog.dateLockWeekday.detail', { accounts }),
  };
  const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  void (parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options));
}

function handleToolbarAction(action: string, value: string): void {
  const manager = accounts;
  if (!manager) return;

  switch (action) {
    case 'addAccount':
      manager.addAccount(uiString('account.defaultName'));
      break;

    case 'switchAccount': {
      const accountId = parseAccountOrLog(value, 'toolbar switchAccount');
      if (accountId) manager.switchAccount(accountId);
      pushToolbarAccounts();
      applyMenu();
      break;
    }

    case 'navPrev':
      void manager.triggerCalendarAction('navPrev');
      break;

    case 'navToday':
      void manager.triggerCalendarAction('navToday');
      break;

    case 'navNext':
      void manager.triggerCalendarAction('navNext');
      break;

    case 'toggleDateLock':
      setNativeToolbarDateLock(manager.toggleKeepAccountsOnSameDate());
      if (manager.isKeepingAccountsOnSameDate()) {
        maybeWarnDateLockWeekdayMismatch(manager);
      }
      break;

    case 'goBack':
      // Back navigates out of subviews (settings, search, editor) or traverses history.
      log.info('Back from mouse side button or navigation shortcut');
      manager.goBack();
      break;

    case 'goForward':
      log.info('Forward from mouse side button or navigation shortcut');
      manager.goForward();
      break;

    case 'quickAdd':
      void handleNewEvent();
      break;

    case 'quickAddTask':
      void handleNewTask();
      break;

    case 'toggleSidebar':
      sidebarManager?.toggleSidebar();
      break;

    case 'sidebarSelectDate':
    case 'sidebarOpenEvent':
    case 'sidebarPopOutEvent':
    case 'sidebarJoinCall':
    case 'sidebarDeleteEvent':
    case 'sidebarCompleteTask':
    case 'sidebarRsvp':
    case 'sidebarRefresh':
    case 'sidebarFilterChanged':
    case 'sidebarSetShowCompletedTasks':
    case 'sidebarSetShowDeclinedEvents':
    case 'sidebarEnsureRange':
    case 'sidebarScroll':
      sidebarManager?.handleSidebarAction(action, value);
      break;

    case 'search':
      handleSearch(value);
      break;

    case 'invitesReadAll':
      calendarService?.handleInvitesReadAll();
      break;

    case 'invite:yes':
    case 'invite:maybe':
    case 'invite:no':
    case 'invite:read':
    case 'invite:open':
      calendarService?.handleInviteAction(action, value);
      break;

    default:
      // A sidebar action added in the addon used to be dropped here until somebody
      // remembered to add it to the list above; `sidebarSetShowCompletedTasks` and
      // `sidebarEnsureRange` both shipped that way. Relay the prefix instead.
      if (action.startsWith('sidebar')) {
        sidebarManager?.handleSidebarAction(action, value);
      }
      break;
  }
}

/**
 * Serves a reload request: Cmd+R, or Reload Calendar in the View menu.
 *
 * It rebuilds the window rather than the account view. A view rebuild is the cheaper
 * repair, and the right one when only the view's compositor has died, but it is what
 * failed on 29 October: twenty of them in twenty seconds, each attaching and
 * navigating a fresh view, with the window still blank until it was closed and
 * rebuilt. A reload request is a user asking for the calendar back, so it does the
 * repair that works rather than one that sometimes does.
 */
function reloadCalendar(): void {
  windowRebuilder.rebuild('reload requested');
}

function createWindow(
  initialAccountId?: AccountId,
  options: { show?: boolean; bounds?: Rectangle } = {},
): void {
  log.info('Creating main window');
  pendingHideReason = undefined;
  currentHiddenReason = undefined;
  // Built opaque from the start when transparency is off, rather than made
  // vibrant and corrected a frame later. Mirrors Magimail's createMainWindow.
  const settings = loadSettings();
  const isSidebarVisible = settings.sidebarVisible !== false;
  const initialMinW = windowMinWidth(isSidebarVisible);
  mainWindow = new BaseWindow(
    createMainWindowOptions({
      title: uiString('window.main.title'),
      width: isSidebarVisible ? 1320 : 1024,
      height: 850,
      minWidth: initialMinW,
      minHeight: CALENDAR_MIN_HEIGHT,
      // Set when this window is a replacement, so it returns to where the user had it.
      bounds: options.bounds,
      ...(settings.transparentBackground
        ? {}
        : {
            vibrancy: undefined as unknown as 'sidebar',
            visualEffectState: undefined as unknown as 'active',
            backgroundColor: getGoogleSurfaceColor(nativeTheme.shouldUseDarkColors),
          }),
    }),
  );

  attachNativeToolbar(mainWindow);

  sidebarManager = new SidebarManager(
    () => mainWindow,
    () => accounts,
    { loadSettings, saveSetting },
    () => getAccountStore().list(),
    () => calendarService,
  );
  sidebarManager.onFilterChanged = pushFilterStateToSurfaces;
  sidebarManager.attach(mainWindow);

  // Coming back to the window is the moment a stale agenda is most visible, and the
  // poller's own cadence is minutes long. `pollOnFocus` rate-limits this itself, so
  // switching between apps does not turn into a request per switch.
  mainWindow.on('focus', () => calendarService?.pollOnFocus());

  mainWindow.on('closed', () => {
    log.info('Main window closed');
    // Nothing is drawing a range any more, so a poll has no view to keep current.
    calendarService?.clearViewedRange();
    // Before the manager goes, so a relaunch restores the account that was last on
    // screen.
    accounts?.persistActiveAccount();
    // The account views outlive the window: nothing else closes them, so without
    // this they hold a renderer each until quit, and their suspend timers fire a few
    // minutes later against a destroyed window.
    accounts?.suspendAllAccounts();
    accounts?.dispose();
    if (accounts) {
      accounts.onAccountsChanged = undefined;
      accounts.onAccountSwitched = undefined;
      accounts.onModeChanged = undefined;
      accounts.onHistoryChanged = undefined;
    }
    findInPageController?.destroy();
    findInPageController = null;
    mainWindow = null;
    accounts = null;
    sidebarManager = null;
  });

  accounts = new AccountsManager(mainWindow, calendarPreloadPath(), getAccountStore(), {
    initialAccountId,
    hideWindow: hideMainWindow,
  });
  setNativeToolbarDateLock(accounts.isKeepingAccountsOnSameDate());
  forgetAccountSettings(new Set(currentAccounts().map((a) => a.id)));

  startFocusFilterWatcher(() => currentAccounts().map((a) => a.id));

  // The pair dates a blank window against the suspension before it; the display and
  // reason separate a system hide from the panel action's own.
  mainWindow.on('show', () => {
    pendingHideReason = undefined;
    currentHiddenReason = undefined;
    log.info(`Main window shown ${describeWindow(mainWindow)}`);
  });
  mainWindow.on('hide', () => {
    const reason = pendingHideReason ?? (app.isHidden() ? 'user' : 'system');
    pendingHideReason = undefined;
    currentHiddenReason = reason;
    log.info(`Main window hidden ${describeWindow(mainWindow, { hiddenReason: reason })}`);
  });
  findInPageController = new FindInPageController(
    mainWindow,
    () => accounts?.getActiveView()?.webContents,
    uiStringTemplate,
  );
  accounts.onAccountSwitched = () => {
    if (!accounts) return;
    findInPageController?.updateTarget();
    // The Back and Forward items are enabled from the account now in the window, and
    // so is the grid toolbar: each account keeps its own Calendar vs Tasks mode.
    applyMenu();
    setNativeToolbarMode(accounts.getActiveViewMode());
    sidebarManager?.updateAccounts(accounts.getAccounts());
  };
  // Accelerated sync when the user mutates calendar events or tasks in the Google Calendar web UI.
  accounts.onSyncMutation = (accountId) => {
    calendarService?.requestImmediatePoll(accountId);
  };
  // The mode of the account on screen, so the toolbar dims `< Today >` and Search in
  // Tasks without the user having to touch anything first.
  accounts.onModeChanged = (mode) => setNativeToolbarMode(mode);
  // History moves without the account changing, and both items have to follow it.
  accounts.onHistoryChanged = () => applyMenu();
  // Window-scoped redraws. App-lifetime reactions to configuration changes are on the
  // account store, so they survive this window closing.
  accounts.onAccountsChanged = () => {
    if (!accounts) return;
    applyMenu();
    pushToolbarAccounts();
    // The dropdown belongs to the account in the window, so it follows the switch.
    calendarService?.setActiveAccount(accounts.getActiveAccountId());
    sidebarManager?.updateAccounts(currentAccounts());
  };
  accounts.onTimeframeChanged = (timeframe, dateStr, firstWeekday) => {
    sidebarManager?.setTimeframe(timeframe, dateStr, firstWeekday);
  };
  accounts.onVisibleRangeChanged = (rangeStart, rangeEnd, timeframe, isActiveAccount) => {
    // Schedule is followed, not read: those days are already cached.
    if (followsDrawnRange(timeframe)) {
      if (isActiveAccount) sidebarManager?.setRange(rangeStart, rangeEnd);
      return;
    }
    if (!reportsDrawnRange(timeframe)) return;
    void calendarService?.showRange(rangeStart, rangeEnd);
  };
  // The Share item offers whatever is in view, so it is pushed as the panel opens and
  // closes rather than resolved on click: the picker reads its items synchronously.
  accounts.eventsForAccount = (accountId) => [...(calendarService?.getEventsFor(accountId) ?? [])];
  accounts.onEventSelectionChanged = () => {
    pushSelectedEventShare();
    // The File > Share entries dim with the same state the toolbar item reads.
    applyMenu();
  };
  accounts.onGridScroll = (hour, hourHeight, gridTop, gridHeight, cardTop) => {
    sidebarManager?.setScrollPosition(hour, hourHeight, gridTop, gridHeight, cardTop);
  };

  if (!menuBarManager) {
    menuBarManager = new MenuBarManager(
      () => mainWindow,
      () => accounts,
      () => calendarService,
      menuBarSettings,
      menuBarWidgetCache,
      (targetAccountId) => void handleNewEvent(targetAccountId, true),
      openSettingsFromMenuBar,
      openAppFromMenuBar,
      (query, accountId) => handleSearch(query, accountId),
      (accountId, eid) => {
        openWindowForAction(windowActionTarget, accountId, { show: false })?.editEventInWindow(
          accountId,
          eid,
        );
      },
    );
  }
  menuBarManager.onHiddenCalendarsChanged = pushFilterStateToSurfaces;
  menuBarManager.onShowCompletedTasksChanged = pushFilterStateToSurfaces;
  menuBarManager.onShowDeclinedEventsChanged = pushFilterStateToSurfaces;

  if (loadSettings().showMenuBarIcon) {
    menuBarManager.createTray();
    menuBarManager.updateAccounts(accounts.getAccounts());
    if (calendarService) {
      menuBarManager.updateEvents(calendarService.getEvents());
    }
  }

  if (accounts) {
    sidebarManager?.updateAccounts(accounts.getAccounts());
  }
  if (calendarService) {
    sidebarManager?.updateEvents(calendarService.getEvents());
  }

  pushToolbarAccounts();
  applyMenu();
  // A window built for an action stays in the background. It is told so explicitly because a window
  // created hidden fires no `hide`.
  if (options.show ?? true) mainWindow.show();
  else accounts?.handleWindowHidden();
}

app.whenReady().then(async () => {
  log.info('App ready');
  setUiLocale(app.getLocale());
  // The region and the 12/24-hour switch both live in NSUserDefaults, which ICU resolves
  // once at launch. Read them here, so a relaunch applies a change.
  setClock(readMacLocale() ?? app.getLocale(), readMacForced24Hour());
  app.setAboutPanelOptions({
    applicationName: 'Magical',
    applicationVersion: app.getVersion(),
    copyright: 'Copyright © 2026 Alex Haslam',
    credits:
      'Not affiliated with Google LLC or Apple Inc. Google Calendar is a trademark of Google LLC. Mac and macOS are trademarks of Apple Inc.',
    website: WEBSITE_URL,
  });
  if (await enforcePrereleaseBuildExpiry()) return;
  logDisplayEnvironment();
  syncExtensionLogs(logDirectory());
  nativeTheme.themeSource = loadSettings().theme;
  // The free-function modules read settings through an injected store rather
  // than reaching for the file themselves; wired once here, before any of
  // them can run.
  setLinksSettingsStore({ loadSettings });
  setAccountPickerSettingsStore({ loadSettings });
  // Before the settings window can be opened: the OS owns this value, and the
  // toggle has to show what macOS actually does, not what we last stored.
  reconcileLaunchAtLogin({ loadSettings, saveSetting });

  // Google Calendar follows `prefers-color-scheme` whenever its own Appearance
  // setting is on "Device", and Electron drives that from `themeSource` — so
  // the theme syncs without injecting a filter over Google's own dark palette,
  // which is what Magimail has to do to Gmail.
  nativeTheme.on('updated', () => {
    accounts?.reinjectCss();
    // An opaque window paints a literal colour, so it has to follow the theme
    // itself — vibrancy would have tracked the appearance for free.
    const isTransparent = loadSettings().transparentBackground;
    if (!isTransparent) applyWindowTransparency(false);
    sidebarManager?.setTransparency(isTransparent, nativeTheme.shouldUseDarkColors);
  });

  if (!setSettingsEventHandler(handleSettingsEvent)) {
    log.warn('The native addon will not load; the Settings window cannot open');
  }
  onNativeToolbarAction(handleToolbarAction);
  initDock();

  // A cold launch can carry a magical:// link. It is read before the window exists
  // because the manager's constructor is what builds and loads an account's view, so
  // the account the link names has to be chosen first.
  const argvUrl = process.argv.find(isIncomingLinkArg);
  // Held raw, because the dispatch converts and logs; this reader converts for itself, since
  // `accountIdFromLink` only understands our own scheme.
  const startupUrl = pendingProtocolUrl ?? argvUrl ?? null;
  const startupAccountId = startupUrl ? accountIdFromLink(incomingLink(startupUrl)) : undefined;
  if (startupUrl) {
    log.info(
      `Cold launch protocol URL detected: ${redactUrl(startupUrl)} ` +
        `targetAccount=${startupAccountId ?? 'none'}`,
    );
  }

  // The account store outlives every window; app-lifetime hooks subscribe once here.
  getAccountStore().onChanged(handleAccountStoreChange);
  // Read before the tray is created, because the popover is told what a Focus silences and a
  // filter that was already on when the app started posts no notification of its own. It is
  // read here because this is what decides whether to post a banner, and a reader behind
  // anything else hands over a filter that is already stale by the time the decision is made.
  onFocusFilterChanged(() => {
    handleFocusFilterChange({
      applyCalendarFocusFilter: () => calendarService?.applyFocusFilter(),
      applyMenu,
      pushSettings: pushSettingsToWindow,
    });
  });
  createWindow(startupAccountId);

  // With no accounts there is no view to draw and nothing a Join or a link can resolve
  // against, so open the only surface that can add one.
  if (currentAccounts().length === 0) {
    log.info('No accounts configured; opening Settings on the Accounts tab');
    openSettingsWindow(currentAccounts(), 'accounts');
  }

  // After the window, because the service needs AccountsManager to navigate on a
  // notification click.
  startCalendarService();

  // Also after the window: an import needs the accounts and their partitions. Anything
  // `open-file` caught during launch is replayed here.
  onIcsFile((filePath) => void handleIcsFile(filePath));

  // Dispatch the startup protocol URL captured above, now that the account it named
  // is the one already loaded.
  if (startupUrl && accounts && calendarService) {
    log.info('Dispatching startup protocol URL:', redactUrl(startupUrl));
    void dispatchProtocolUrl(startupUrl);
    pendingProtocolUrl = null;
  }

  // After the handler, so a launch that came from a double-clicked file imports it rather
  // than meeting a dialog about defaults first.
  void offerToBecomeDefault(mainWindow, { loadSettings, saveSetting });

  powerMonitor.on('resume', () => {
    log.info('System resumed from sleep, refreshing calendar view');
    accounts?.reloadActive();
  });

  app.on('activate', () => {
    if (!mainWindow) createWindow();
    else mainWindow.show();
  });
});

app.on('before-quit', () => {
  quitting = true;
  log.info('App shutting down; suspending accounts');
  calendarService?.stop();
  menuBarManager?.destroyTray();
  accounts?.persistActiveAccount();
  accounts?.suspendAllAccounts();
  accounts?.flushAccountSessions();
});

// After the tray teardown above, which is what queues the status item's last line: closing the
// sink releases its queue, and those lines still reach `main.log`.
app.on('will-quit', () => {
  closeNativeLog();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
