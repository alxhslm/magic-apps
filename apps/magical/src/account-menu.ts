import type { AccountId } from '@magic-apps/core';
import type { CalendarAccount } from './accounts.js';
import { isAccountDisabledByFocus } from './focus-filter-manager.js';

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
  switchToIndex(index: number): void;
}

/** Switches the open window, or opens one on the chosen account when no window exists. */
export function switchToMenuAccount(
  accounts: readonly CalendarAccount[],
  index: number,
  manager: AccountMenuSwitchTarget | null,
  openWindowForAccount: (accountId: AccountId) => void,
): void {
  const target = accounts[index];
  if (!target) return;
  if (manager) manager.switchToIndex(index);
  else openWindowForAccount(target.id);
}
