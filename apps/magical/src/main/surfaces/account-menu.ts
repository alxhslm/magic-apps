import {
  accountMenuAccounts as buildAccountMenuAccounts,
  type AccountId,
  type AccountMenuAccounts,
} from '@magic-apps/core';
import type { CalendarAccount } from '../owners/accounts/accounts.js';
import { isAccountDisabledByFocus } from '../owners/focus-filter/focus-filter-manager.js';

export type {
  AccountMenuAccount,
  AccountMenuAccounts,
  AccountMenuSwitchTarget,
} from '@magic-apps/core';
export { switchToMenuAccount } from '@magic-apps/core';

/** The Accounts menu rows, computed from every configured account rather than the filtered set. */
export function accountMenuAccounts(
  accounts: readonly CalendarAccount[],
  activeAccountId: AccountId | undefined,
): AccountMenuAccounts {
  return buildAccountMenuAccounts(accounts, activeAccountId, (account, active) =>
    isAccountDisabledByFocus(account, active),
  );
}
