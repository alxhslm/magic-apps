import type { AccountId } from '@magic-apps/core';
import type { AccountChange } from './account-store.js';
import type { CalendarAccount } from './accounts.js';
import { reloadFocusFilter } from './focus-filter-manager.js';

export interface CalendarLifecycle {
  forgetAccount(accountId: AccountId): void;
  syncPollers(): void;
  applyFocusFilter(): void;
}

export interface AccountListSurface {
  updateAccounts(accounts: CalendarAccount[]): void;
}

export interface AccountSettingsOwner {
  forgetAccountSettings(liveIds: ReadonlySet<AccountId>): void;
  pushAccountsToSettings(accounts: CalendarAccount[]): void;
  pushSettings(): void;
}

export interface AccountSurfacesContext {
  store: { list(): CalendarAccount[] };
  calendar: CalendarLifecycle | null;
  menuBar: AccountListSurface | null;
  sidebar: AccountListSurface | null;
  settings: AccountSettingsOwner;
  menu: { apply(): void };
  dock: { update(count: number): void };
  lifecycle: { clearAccountPartition(account: CalendarAccount): void };
  activeAccount: {
    loadLastActiveAccountId(): string;
    saveLastActiveAccountId(accountId: string): void;
  };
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
  windowOpen: boolean,
): void {
  const list = context.store.list();
  const liveIds = list.map((a) => a.id);
  context.settings.forgetAccountSettings(new Set(liveIds));
  // The stored Focus names accounts, so removing one leaves entries pointing at nothing,
  // and a filter that named only that account would silence everything that remains.
  // Prune before any surface redraws, so the tray is never pushed with the dead filter.
  reloadFocusFilter(liveIds);
  if (change.type === 'removed') {
    context.calendar?.forgetAccount(change.account.id);
    context.lifecycle.clearAccountPartition(change.account);
    if (!windowOpen && context.activeAccount.loadLastActiveAccountId() === change.account.id) {
      context.activeAccount.saveLastActiveAccountId('');
    }
  }

  context.menuBar?.updateAccounts(list);
  context.sidebar?.updateAccounts(list);
  context.calendar?.syncPollers();
  context.settings.pushAccountsToSettings(list);
  context.menu.apply();
}

export function publishDockBadge(context: AccountSurfacesContext, count: number): void {
  context.dock.update(count);
}

/**
 * Applies a Focus change to Magical's surfaces.
 *
 * The calendar service owns the pending invitations and the reports that redraw the toolbar
 * and menu bar, so this call reaches those surfaces through one path.
 */
export function handleFocusFilterChange(context: AccountSurfacesContext): void {
  context.calendar?.applyFocusFilter();
  context.menu.apply();
  context.settings.pushSettings();
}
