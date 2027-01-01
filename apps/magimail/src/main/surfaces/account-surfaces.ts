import {
  calculateAggregateBadge,
  calculateAggregateUnread,
  clearAccountPartition,
  type AccountConfig,
  type AccountId,
} from '@magic-apps/core';
import type { AccountChange } from '../owners/accounts/account-store.js';
import {
  updateDockBadge,
  type ArrivalBadgeState,
  type DockSettingsStore,
} from '../owners/dock/dock.js';
import {
  clearRememberedActiveAccount,
  pushAccountsToSettings,
  pushFocusFilterState,
} from '../owners/settings/settings.js';
import {
  filterAccountsByFocus,
  getActiveFocusFilter,
  reloadFocusFilter,
  type FocusFilterState,
} from '../owners/focus-filter/focus-filter-manager.js';
import {
  forgetWidgetMessages,
  refreshWidgetCacheSnapshot,
  type WidgetMessageSources,
} from '../owners/widgets/widget-cache.js';

export interface AccountSurfacesStore {
  list(): AccountConfig[];
}

export interface FocusedAccountsSource {
  getFocusedAccounts(): AccountConfig[];
}

export interface FocusFilterWindow extends FocusedAccountsSource {
  setFocusFilter(filter: FocusFilterState | null): void;
}

export interface AccountListSurfaces {
  updateApplicationMenu(): void;
}

/** The tray's state flags; an omitted flag keeps the value the tray last cached. */
export interface TrayState {
  isOffline?: boolean;
  isRestricted?: boolean;
}

export interface TraySurface {
  updateTrayData(accounts: AccountConfig[], totalUnread: number, state?: TrayState): void;
}

export interface AttentionMailboxSources extends WidgetMessageSources {
  getFocusedArrivals(): ArrivalBadgeState;
  hasRestrictedAccounts(): boolean;
  forgetAccountState(liveAccountIds: readonly AccountId[]): void;
}

/**
 * The owners the attention surfaces are written through.
 *
 * The menu bar owns the tray, the mailbox owner owns arrivals and feed state, and the dock
 * writer reads its settings slice. `account-surfaces` only orders the writes so the tray,
 * widget cache and dock badge describe the same unread total.
 */
export interface AttentionContext {
  menuBar: TraySurface;
  mailboxSources: AttentionMailboxSources;
  dockSettings: DockSettingsStore;
}

export interface AccountSurfacesContext {
  store: AccountSurfacesStore;
  attention: AttentionContext;
  navigation: AccountListSurfaces;
}

/** The accounts the active Focus Filter includes, whether or not a window exists. */
export function focusedAccounts(
  store: AccountSurfacesStore,
  window: FocusedAccountsSource | null,
): AccountConfig[] {
  if (window) return window.getFocusedAccounts();
  return filterAccountsByFocus(store.list(), getActiveFocusFilter());
}

/**
 * The accounts the Focus Filter includes and their unread total, as a publish needs them.
 *
 * The total is summed here and nowhere else in the app, so the tray and the widget cache are
 * built from one sum, and every caller asks for a publish rather than working the sum out for
 * itself. The badge is written in the same pass from its own filtered figure.
 */
function focusedTotal(
  store: AccountSurfacesStore,
  window: FocusedAccountsSource | null,
): { focused: AccountConfig[]; totalUnread: number } {
  const focused = focusedAccounts(store, window);
  return { focused, totalUnread: calculateAggregateUnread(focused) };
}

/** Writes the tray for a total already summed. */
function updateTray(
  context: AttentionContext,
  focused: AccountConfig[],
  totalUnread: number,
  state: TrayState,
): void {
  context.menuBar.updateTrayData(focused, totalUnread, {
    ...state,
    isRestricted: context.mailboxSources.hasRestrictedAccounts(),
  });
}

/** Writes the tray alone, without the widget cache read a new snapshot costs. */
export function publishTray(
  context: AttentionContext,
  store: AccountSurfacesStore,
  window: FocusedAccountsSource | null,
  state: TrayState = {},
): void {
  const { focused, totalUnread } = focusedTotal(store, window);
  updateTray(context, focused, totalUnread, state);
}

/**
 * Writes the tray, widget cache and dock badge together from one unread total.
 *
 * A new unread total, a Focus change and a configured account added or removed all reach
 * the surfaces here, whether the main window is open or closed, so none is left describing
 * a count the others have moved past.
 */
export function publishAttentionSurfaces(
  context: AttentionContext,
  store: AccountSurfacesStore,
  window: FocusedAccountsSource | null,
  state: TrayState = {},
): void {
  const { focused, totalUnread } = focusedTotal(store, window);
  updateTray(context, focused, totalUnread, state);
  void refreshWidgetCacheSnapshot(focused, totalUnread, context.mailboxSources);
  updateDockBadge(
    calculateAggregateBadge(focused),
    context.dockSettings,
    context.mailboxSources.getFocusedArrivals(),
  );
}

/** Writes the dock badge alone, so arrival counts skip the widget cache read. */
export function publishDockBadge(
  context: AttentionContext,
  focused: AccountConfig[],
  arrivals: ArrivalBadgeState,
): void {
  updateDockBadge(calculateAggregateBadge(focused), context.dockSettings, arrivals);
}

/**
 * Redraws the app-level surfaces that show the configured account list.
 *
 * Both prunes come first, so no surface redraw can see an account that has just gone: the
 * widget cache and mailbox owner drop state keyed by accounts that are no longer
 * configured, and the stored Focus is cut back to live ids before anything is read or drawn.
 */
export function refreshAccountSurfaces(
  context: AccountSurfacesContext,
  window: FocusedAccountsSource | null,
): void {
  const { store, attention, navigation } = context;
  const currentAccounts = store.list();
  const liveAccountIds = currentAccounts.map((a) => a.id);
  forgetWidgetMessages(liveAccountIds);
  attention.mailboxSources.forgetAccountState(liveAccountIds);

  reloadFocusFilter(liveAccountIds);

  navigation.updateApplicationMenu();
  // The Settings window keeps its own copy of the account list, taken when it
  // opened, so it has to be told when one is added, removed, reordered or
  // renamed; otherwise its Accounts pane goes stale while the toolbar
  // switcher updates.
  pushAccountsToSettings(currentAccounts);

  // The attention surfaces are written for a window's manager as well as for its
  // absence: the manager reports the same focused accounts, so publishing from here keeps
  // one writer of them rather than one per window state.
  publishAttentionSurfaces(attention, store, window);
}

/**
 * App-lifetime work when configured accounts change.
 *
 * Attached once to the store, not to a window's manager, so the tray and settings
 * window stay in step while the main window is closed.
 */
export function handleAccountStoreChange(
  change: AccountChange,
  context: AccountSurfacesContext,
  window: FocusedAccountsSource | null,
): void {
  if (change.type === 'removed') {
    clearAccountPartition(change.account);
    if (!window) clearRememberedActiveAccount(change.account.id);
  }
  if (!window) refreshAccountSurfaces(context, window);
}

/** Applies a Focus change to the window when there is one, otherwise redraws the surfaces. */
export function handleFocusFilterChange(
  filter: FocusFilterState | null,
  context: AccountSurfacesContext,
  window: FocusFilterWindow | null,
): void {
  if (window) window.setFocusFilter(filter);
  else refreshAccountSurfaces(context, window);
  pushFocusFilterState();
}
