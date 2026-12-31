import type { AccountId } from '@magic-apps/core';
import type { AccountChange } from './account-store.js';
import type { CalendarAccount } from './accounts.js';
import {
  clearRememberedActiveAccount,
  forgetAccountSettings,
  pushAccountsToSettings,
  pushSettingsToWindow,
} from './settings.js';
import { clearAccountPartition } from './account-partition.js';
import type { EventsByAccount } from './calendar-cache.js';
import { updateDockBadge } from './dock.js';
import { reloadFocusFilter } from './focus-filter-manager.js';

export interface CalendarLifecycle {
  forgetAccount(accountId: AccountId): void;
  syncPollers(): void;
  applyFocusFilter(): void;
  getEvents(): EventsByAccount;
  accountsNeedingSignIn(): Set<string>;
}

export interface AccountListSurface {
  updateAccounts(accounts: CalendarAccount[]): void;
}

export interface AccountSurfacesContext {
  store: { list(): CalendarAccount[] };
  calendar: CalendarLifecycle | null;
  menuBar: AccountListSurface | null;
  sidebar: AccountListSurface | null;
  menu: { apply(): void };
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
  forgetAccountSettings(new Set(liveIds));
  // The stored Focus names accounts, so removing one leaves entries pointing at nothing,
  // and a filter that named only that account would silence everything that remains.
  // Prune before any surface redraws, so the tray is never pushed with the dead filter.
  reloadFocusFilter(liveIds);
  if (change.type === 'removed') {
    context.calendar?.forgetAccount(change.account.id);
    clearAccountPartition(change.account);
    if (!windowOpen) clearRememberedActiveAccount(change.account.id);
  }

  context.menuBar?.updateAccounts(list);
  context.sidebar?.updateAccounts(list);
  context.calendar?.syncPollers();
  pushAccountsToSettings(
    list,
    context.calendar?.getEvents(),
    context.calendar?.accountsNeedingSignIn() ?? new Set(),
  );
  context.menu.apply();
}

export function publishDockBadge(count: number): void {
  updateDockBadge(count);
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
  pushSettingsToWindow();
}
