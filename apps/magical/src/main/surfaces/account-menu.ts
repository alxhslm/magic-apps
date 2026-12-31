import type { AccountId } from '@magic-apps/core';
import type { CalendarAccount } from '../owners/accounts/accounts.js';
import { isAccountDisabledByFocus } from '../owners/focus-filter/focus-filter-manager.js';

export interface AccountMenuAccount {
  id: AccountId;
  name: string;
  disabledByFocus: boolean;
}

export interface AccountMenuAccounts {
  accounts: AccountMenuAccount[];
  activeAccountId: AccountId | undefined;
}

/** The Accounts menu rows, computed from every configured account rather than the filtered set. */
export function accountMenuAccounts(
  accounts: readonly CalendarAccount[],
  activeAccountId: AccountId | undefined,
): AccountMenuAccounts {
  return {
    accounts: accounts.map((account) => ({
      id: account.id,
      name: account.name,
      disabledByFocus: isAccountDisabledByFocus(account, activeAccountId),
    })),
    activeAccountId,
  };
}

export interface AccountMenuSwitchTarget {
  switchAccount(accountId: AccountId): void;
}

/** Switches the open window, or opens one on the chosen account when no window exists. */
export function switchToMenuAccount(
  configuredAccounts: () => readonly CalendarAccount[],
  accountId: AccountId,
  manager: AccountMenuSwitchTarget | null,
  openWindowForAccount: (accountId: AccountId) => void,
): void {
  // The menu is built before a click arrives, so the account behind the row can already
  // be gone. Reading the accounts here is what keeps that click from switching, or
  // opening a window, for an account that is no longer configured.
  if (!configuredAccounts().some((account) => account.id === accountId)) return;
  if (manager) manager.switchAccount(accountId);
  else openWindowForAccount(accountId);
}
