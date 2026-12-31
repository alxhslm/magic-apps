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
  updateDockBadge(count: number): void;
}

export interface AccountSurfacesContext {
  store: { list(): CalendarAccount[] };
  manager: () => object | null;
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
    context.hooks.clearAccountPartition(change.account);
    if (!context.manager() && context.loadLastActiveAccountId() === change.account.id) {
      context.saveLastActiveAccountId('');
    }
  }

  context.hooks.updateMenuBarAccounts(list);
  context.hooks.updateSidebarAccounts(list);
  context.hooks.syncPollers();
  context.hooks.pushAccountsToSettings(list);
  context.hooks.applyMenu();
}

export function publishDockBadge(
  context: Pick<AccountSurfacesContext, 'hooks'>,
  count: number,
): void {
  context.hooks.updateDockBadge(count);
}

export interface FocusFilterChangeContext {
  applyCalendarFocusFilter(): void;
  applyMenu(): void;
  pushSettings(): void;
}

/**
 * Applies a Focus change to Magical's surfaces.
 *
 * The calendar service owns the pending invitations and the reports that redraw the toolbar
 * and menu bar, so this call reaches those surfaces through one path.
 */
export function handleFocusFilterChange(context: FocusFilterChangeContext): void {
  context.applyCalendarFocusFilter();
  context.applyMenu();
  context.pushSettings();
}
