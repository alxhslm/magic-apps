import type { AccountId } from './account.js';

export interface AccountMenuAccount {
  id: AccountId;
  name: string;
  disabledByFocus: boolean;
}

export interface AccountMenuAccounts {
  accounts: AccountMenuAccount[];
  activeAccountId: AccountId | undefined;
}

export interface AccountMenuSwitchTarget {
  switchAccount(accountId: AccountId): void;
}

/**
 * The Accounts menu rows for every configured account.
 *
 * Each app supplies its own Focus rule, because what counts as disabled differs: Magimail
 * decides from the account id, while Magical needs the account and its calendars and never
 * disables the open account.
 */
export function accountMenuAccounts<T extends { id: AccountId; name: string }>(
  accounts: readonly T[],
  activeAccountId: AccountId | undefined,
  isDisabledByFocus: (account: T, activeAccountId: AccountId | undefined) => boolean,
): AccountMenuAccounts {
  return {
    accounts: accounts.map((account) => ({
      id: account.id,
      name: account.name,
      disabledByFocus: isDisabledByFocus(account, activeAccountId),
    })),
    activeAccountId,
  };
}

/** Switches the open window, or opens one on the chosen account when no window exists. */
export function switchToMenuAccount<T extends { id: AccountId }>(
  configuredAccounts: () => readonly T[],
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
