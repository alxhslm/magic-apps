import type { AccountConfig, AccountId } from '@magic-apps/core';
import type { AccountChange } from './account-store.js';
import type { ArrivalBadgeState } from './dock.js';
import {
  filterAccountsByFocus,
  getActiveFocusFilter,
  reloadFocusFilter,
  type FocusFilterState,
} from './focus-filter-manager.js';

export interface AccountSurfacesStore {
  list(): AccountConfig[];
}

export interface FocusedAccountsSource {
  getFocusedAccounts(): AccountConfig[];
}

/** The tray's state flags; an omitted flag keeps the value the tray last cached. */
export interface TrayState {
  isOffline?: boolean;
  isRestricted?: boolean;
}

export interface AccountSurfaceHooks {
  updateApplicationMenu(): void;
  pushAccountsToSettings(accounts: AccountConfig[]): void;
  updateTrayData(accounts: AccountConfig[], totalUnread: number, state?: TrayState): void;
  refreshWidgetCache(accounts: AccountConfig[], totalUnread: number): void;
  updateDockBadge(count: number, arrivals?: ArrivalBadgeState): void;
  getFocusedArrivals(): ArrivalBadgeState | undefined;
  calculateAggregateUnread(accounts: AccountConfig[]): number;
  calculateAggregateBadge(accounts: AccountConfig[]): number;
  clearAccountPartition(account: AccountConfig): void;
  /** Whether a Workspace administrator is refusing any tracked account's Atom feed. */
  hasRestrictedAccounts(): boolean;
  /**
   * Drops the account-keyed state main keeps for accounts that are no longer configured.
   *
   * The widget cache and the restriction set belong to main, so a removal asks for the prune
   * instead of reaching into their storage.
   */
  forgetAccountState(liveAccountIds: readonly AccountId[]): void;
  loadSettings(): { lastActiveAccountId?: string };
  saveSetting(key: 'lastActiveAccountId', value: string): void;
}

export interface AccountSurfacesContext {
  store: AccountSurfacesStore;
  manager: () => FocusedAccountsSource | null;
  hooks: AccountSurfaceHooks;
}

/** The accounts the active Focus Filter includes, whether or not a window exists. */
export function focusedAccounts(
  store: AccountSurfacesStore,
  manager: FocusedAccountsSource | null,
): AccountConfig[] {
  if (manager) return manager.getFocusedAccounts();
  return filterAccountsByFocus(store.list(), getActiveFocusFilter());
}

/**
 * Writes the tray alone, without the widget cache read a new snapshot costs.
 *
 * A poll that asked for a sign-in, one a Workspace administrator restricted and one that
 * could not reach the network move the tray's state and nothing else, so they come through
 * here. The restriction flag is the one this process knows from the accounts it tracks; the
 * caller adds only the offline state, which it alone observes.
 */
export function publishTray(
  context: Pick<AccountSurfacesContext, 'hooks'>,
  focused: AccountConfig[],
  totalUnread: number,
  state: TrayState = {},
): void {
  context.hooks.updateTrayData(focused, totalUnread, {
    ...state,
    isRestricted: context.hooks.hasRestrictedAccounts(),
  });
}

/**
 * Writes the three surfaces whose job is to pull attention: the tray, the widget cache and
 * the dock badge.
 *
 * A new unread total, a Focus change and a configured account added or removed all reach the
 * surfaces here, whether the main window is open or closed, so none of them is left
 * describing a count the others have moved past. Arrival counts move only the badge and come
 * through `publishDockBadge` beside this, and a report that moves the tray alone comes
 * through `publishTray`. The menu bar and tray show everything; the dock badge is the
 * attention surface and counts only the categories the user has not silenced, so it reads
 * its own total.
 */
export function publishAttentionSurfaces(
  context: AccountSurfacesContext,
  focused: AccountConfig[],
  totalUnread: number,
  state: TrayState = {},
): void {
  const { hooks } = context;
  publishTray(context, focused, totalUnread, state);
  hooks.refreshWidgetCache(focused, totalUnread);
  hooks.updateDockBadge(hooks.calculateAggregateBadge(focused), hooks.getFocusedArrivals());
}

/**
 * Writes the dock badge alone.
 *
 * Arrival counts move the badge and nothing else: the widget snapshot is built from the
 * message lists and the unread total, so a poll does not re-read the message lists.
 * The arrivals come with the call because the seed the launch starts from is reported while
 * the sources are still being built, before main can ask them for their total.
 */
export function publishDockBadge(
  context: Pick<AccountSurfacesContext, 'store' | 'manager' | 'hooks'>,
  arrivals: ArrivalBadgeState,
): void {
  const focused = focusedAccounts(context.store, context.manager());
  context.hooks.updateDockBadge(context.hooks.calculateAggregateBadge(focused), arrivals);
}

/**
 * Redraws the app-level surfaces that show the configured account list.
 *
 * Both prunes come first, so no surface redraw can see an account that has just gone: main
 * drops the state it caches for the accounts that are no longer configured, and the stored
 * Focus is cut back to the live ids before anything is read or drawn.
 */
export function refreshAccountSurfaces(context: AccountSurfacesContext): void {
  const { store, manager, hooks } = context;
  const currentAccounts = store.list();
  const liveAccountIds = currentAccounts.map((a) => a.id);
  hooks.forgetAccountState(liveAccountIds);

  reloadFocusFilter(liveAccountIds);

  hooks.updateApplicationMenu();
  // The Settings window keeps its own copy of the account list, taken when it
  // opened, so it has to be told when one is added, removed, reordered or
  // renamed; otherwise its Accounts pane goes stale while the toolbar
  // switcher updates.
  hooks.pushAccountsToSettings(currentAccounts);

  // The attention surfaces are written for a window's manager as well as for its
  // absence: the manager reports the same focused list and total, so publishing from
  // here keeps one writer of them rather than one per window state.
  const focused = focusedAccounts(store, manager());
  publishAttentionSurfaces(context, focused, hooks.calculateAggregateUnread(focused));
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
): void {
  if (change.type === 'removed') {
    // An account id is never reused, so the partition it used is never signed in to again:
    // its cookies are a Google session left on disk for the life of the install. Clearing
    // removes the credential now; the directory itself is swept on the next launch.
    context.hooks.clearAccountPartition(change.account);
    if (
      !context.manager() &&
      context.hooks.loadSettings().lastActiveAccountId === change.account.id
    ) {
      context.hooks.saveSetting('lastActiveAccountId', '');
    }
  }
  if (!context.manager()) refreshAccountSurfaces(context);
}

export interface FocusFilterChangeContext {
  manager(): { setFocusFilter(filter: FocusFilterState | null): void } | null;
  refreshAccountSurfaces(): void;
  pushFocusFilterState(): void;
}

/** Applies a Focus change to the window when there is one, otherwise redraws the surfaces. */
export function handleFocusFilterChange(
  filter: FocusFilterState | null,
  context: FocusFilterChangeContext,
): void {
  const manager = context.manager();
  if (manager) manager.setFocusFilter(filter);
  else context.refreshAccountSurfaces();
  context.pushFocusFilterState();
}
