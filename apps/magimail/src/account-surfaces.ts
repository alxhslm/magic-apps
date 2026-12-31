import { calculateAggregateUnread, type AccountConfig } from '@magic-apps/core';
import type { AccountChange } from './account-store.js';
import type { AccountAttention } from './account-attention.js';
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

export interface FocusFilterWindow extends FocusedAccountsSource {
  setFocusFilter(filter: FocusFilterState | null): void;
}

export interface AccountListSurfaces {
  updateApplicationMenu(): void;
  pushAccounts(accounts: AccountConfig[]): void;
  pushFocusFilterState(): void;
}

export interface AccountLifecycle {
  clearAccountPartition(account: AccountConfig): void;
}

export interface AccountSurfacesSettings {
  loadSettings(): { lastActiveAccountId?: string };
  saveSetting(key: 'lastActiveAccountId', value: string): void;
}

/**
 * The app-lifetime collaborators a surface change acts through.
 *
 * `attention` owns the tray, widget cache, dock badge and the account-keyed state they read;
 * `navigation` owns the menu and Settings list; `lifecycle` clears a removed account's
 * partition. The open window is passed with each change rather than held here, because it
 * comes and goes while this context lives for the process.
 */
export interface AccountSurfacesContext {
  store: AccountSurfacesStore;
  attention: Pick<AccountAttention, 'forgetAccounts' | 'publishAttention'>;
  navigation: AccountListSurfaces;
  lifecycle: AccountLifecycle;
  settings: AccountSurfacesSettings;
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
 * Redraws the app-level surfaces that show the configured account list.
 *
 * Both prunes come first, so no surface redraw can see an account that has just gone: the
 * attention owner drops the state keyed by accounts that are no longer configured, and the
 * stored Focus is cut back to the live ids before anything is read or drawn.
 */
export function refreshAccountSurfaces(
  context: AccountSurfacesContext,
  window: FocusedAccountsSource | null,
): void {
  const { store, attention, navigation } = context;
  const currentAccounts = store.list();
  const liveAccountIds = currentAccounts.map((a) => a.id);
  attention.forgetAccounts(liveAccountIds);

  reloadFocusFilter(liveAccountIds);

  navigation.updateApplicationMenu();
  // The Settings window keeps its own copy of the account list, taken when it
  // opened, so it has to be told when one is added, removed, reordered or
  // renamed; otherwise its Accounts pane goes stale while the toolbar
  // switcher updates.
  navigation.pushAccounts(currentAccounts);

  // The attention surfaces are written for a window's manager as well as for its
  // absence: the manager reports the same focused list and total, so publishing from
  // here keeps one writer of them rather than one per window state.
  const focused = focusedAccounts(store, window);
  attention.publishAttention(focused, calculateAggregateUnread(focused));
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
    // An account id is never reused, so the partition it used is never signed in to again:
    // its cookies are a Google session left on disk for the life of the install. Clearing
    // removes the credential now; the directory itself is swept on the next launch.
    context.lifecycle.clearAccountPartition(change.account);
    if (!window && context.settings.loadSettings().lastActiveAccountId === change.account.id) {
      context.settings.saveSetting('lastActiveAccountId', '');
    }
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
  context.navigation.pushFocusFilterState();
}
