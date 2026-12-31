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

export interface AccountSurfaceHooks {
  updateApplicationMenu(): void;
  pushAccountsToSettings(accounts: AccountConfig[]): void;
  updateTrayData(
    accounts: AccountConfig[],
    totalUnread: number,
    options?: { isRestricted?: boolean },
  ): void;
  refreshWidgetCache(accounts: AccountConfig[], totalUnread: number): void;
  updateDockBadge(count: number, arrivals?: ArrivalBadgeState): void;
  getFocusedArrivals(): ArrivalBadgeState | undefined;
  calculateAggregateUnread(accounts: AccountConfig[]): number;
  calculateAggregateBadge(accounts: AccountConfig[]): number;
  clearAccountPartition(account: AccountConfig): void;
  loadSettings(): { lastActiveAccountId?: string };
  saveSetting(key: 'lastActiveAccountId', value: string): void;
}

export interface AccountSurfacesContext {
  store: AccountSurfacesStore;
  manager: () => FocusedAccountsSource | null;
  restrictedAccounts: Set<AccountId>;
  lastWidgetMessages: Map<AccountId, unknown>;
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
 * Writes the three surfaces whose job is to pull attention: the tray, the widget cache and
 * the dock badge.
 *
 * A new unread total, a Focus change and a configured account added or removed all reach the
 * surfaces here, whether the main window is open or closed, so none of them is left
 * describing a count the others have moved past. Arrival counts move only the badge and come
 * through `publishDockBadge` beside this. The menu bar and tray show everything; the dock
 * badge is the attention surface and counts only the categories the user has not silenced,
 * so it reads its own total.
 */
export function publishAttentionSurfaces(
  context: AccountSurfacesContext,
  focused: AccountConfig[],
  totalUnread: number,
): void {
  const { restrictedAccounts, hooks } = context;
  hooks.updateTrayData(focused, totalUnread, { isRestricted: restrictedAccounts.size > 0 });
  hooks.refreshWidgetCache(focused, totalUnread);
  hooks.updateDockBadge(hooks.calculateAggregateBadge(focused), hooks.getFocusedArrivals());
}

/**
 * Writes the dock badge alone.
 *
 * Arrival counts move the badge and nothing else: the widget snapshot is built from the
 * message lists and the unread total, so re-reading its cache per poll would buy nothing.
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
 * Pruning the stored Focus comes first, so no surface redraw can see a filter naming an
 * account that has just gone.
 */
export function refreshAccountSurfaces(context: AccountSurfacesContext): void {
  const { store, manager, restrictedAccounts, lastWidgetMessages, hooks } = context;
  const currentAccounts = store.list();
  const liveIds = new Set(currentAccounts.map((a) => a.id));
  for (const id of restrictedAccounts) {
    if (!liveIds.has(id)) restrictedAccounts.delete(id);
  }
  for (const id of lastWidgetMessages.keys()) {
    if (!liveIds.has(id)) lastWidgetMessages.delete(id);
  }

  reloadFocusFilter([...liveIds]);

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
