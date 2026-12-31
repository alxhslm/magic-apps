import type { AccountConfig, AccountId } from '@magic-apps/core';
import { isAccountDisabledByFocus } from './focus-filter-manager.js';

export interface AccountMenuAccounts {
  accountNames: string[];
  disabledAccountIndices: number[];
  activeAccountIndex: number;
}

/** The Accounts menu rows, computed from every configured account rather than the focused list. */
export function accountMenuAccounts(
  accounts: readonly AccountConfig[],
  activeAccountId: AccountId | undefined,
): AccountMenuAccounts {
  return {
    accountNames: accounts.map((a) => a.name),
    disabledAccountIndices: accounts
      .map((a, i) => (isAccountDisabledByFocus(a.id) ? i : -1))
      .filter((i) => i >= 0),
    activeAccountIndex: accounts.findIndex((a) => a.id === activeAccountId),
  };
}

export interface AccountMenuSwitchTarget {
  switchToIndex(index: number): void;
}

/** Switches the open window, or opens one on the chosen account when no window exists. */
export function switchToMenuAccount(
  accounts: readonly AccountConfig[],
  index: number,
  manager: AccountMenuSwitchTarget | null,
  openWindowForAccount: (accountId: AccountId) => void,
): void {
  const target = accounts[index];
  if (!target) return;
  if (manager) manager.switchToIndex(index);
  else openWindowForAccount(target.id);
}
