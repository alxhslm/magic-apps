import type { AccountId } from '@magic-apps/core';
import type { AccountChange } from './account-store.js';
import type { CalendarAccount } from './accounts.js';
import { reloadFocusFilter } from './focus-filter-manager.js';

export interface AccountSurfacesHooks {
  forgetAccountSettings(liveIds: ReadonlySet<AccountId>): void;
  forgetCalendarAccount(accountId: AccountId): void;
  clearAccountPartition(account: CalendarAccount): void;
  updateMenuBarAccounts(accounts: CalendarAccount[]): void;
  updateSidebarAccounts(accounts: CalendarAccount[]): void;
  syncPollers(): void;
  pushAccountsToSettings(accounts: CalendarAccount[]): void;
  applyMenu(): void;
}

export interface AccountSurfacesContext {
  store: { list(): CalendarAccount[] };
  manager: () => unknown | null;
  loadLastActiveAccountId(): string;
  saveLastActiveAccountId(accountId: string): void;
  hooks: AccountSurfacesHooks;
}

/**
 * App-lifetime work when configured accounts change.
 *
 * Attached once to the store, not to a window's manager: the menu bar, alert service and
 * Settings window keep running after the main window closes.
 */
export function handleAccountStoreChange(
  change: AccountChange,
  context: AccountSurfacesContext,
): void {
  const list = context.store.list();
  const liveIds = list.map((a) => a.id);
  context.hooks.forgetAccountSettings(new Set(liveIds));
  // The stored Focus names accounts, so removing one leaves entries pointing at nothing,
  // and a filter that named only that account would silence everything that remains.
  // Prune before any surface redraws, so the tray is never pushed with the dead filter.
  reloadFocusFilter(liveIds);
  if (change.type === 'removed') {
    context.hooks.forgetCalendarAccount(change.account.id);
    // The account id is never reused, so its partition never signs in again. Clearing
    // removes the credential now; the directory itself is swept on the next launch.
    context.hooks.clearAccountPartition(change.account);
    if (!context.manager() && context.loadLastActiveAccountId() === change.account.id) {
      context.saveLastActiveAccountId('');
    }
  }

  context.hooks.updateMenuBarAccounts(list);
  context.hooks.updateSidebarAccounts(list);
  // An account that was just removed has to take its poller and its cached events with
  // it, or the agenda keeps drawing a diary whose filter row no longer exists. Cheap
  // when nothing changed, and it runs the prune that `syncPollers` owns.
  context.hooks.syncPollers();
  context.hooks.pushAccountsToSettings(list);
  context.hooks.applyMenu();
}

export interface FocusFilterChangeContext {
  manager(): unknown | null;
  applyCalendarFocusFilter(): void;
  updateToolbarAccounts(): void;
  applyMenu(): void;
  applyMenuBarFocusFilter(): void;
  pushSettings(): void;
}

/** Applies a Focus change to every surface; the toolbar is skipped when no window owns it. */
export function handleFocusFilterChange(context: FocusFilterChangeContext): void {
  context.applyCalendarFocusFilter();
  // The switcher's dots and the Accounts menu carry the filter as emphasis, so both are
  // redrawn here rather than waiting for the next poll or account change.
  if (context.manager()) context.updateToolbarAccounts();
  context.applyMenu();
  context.applyMenuBarFocusFilter();
  context.pushSettings();
}
