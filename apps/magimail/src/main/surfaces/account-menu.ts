import {
  accountMenuAccounts as buildAccountMenuAccounts,
  type AccountConfig,
  type AccountId,
  type AccountMenuAccounts,
} from '@magic-apps/core';
import { isAccountDisabledByFocus } from '../owners/focus-filter/focus-filter-manager.js';

export type {
  AccountMenuAccount,
  AccountMenuAccounts,
  AccountMenuSwitchTarget,
} from '@magic-apps/core';
export { switchToMenuAccount } from '@magic-apps/core';

/** The Accounts menu rows, computed from every configured account rather than the focused list. */
export function accountMenuAccounts(
  accounts: readonly AccountConfig[],
  activeAccountId: AccountId | undefined,
): AccountMenuAccounts {
  return buildAccountMenuAccounts(accounts, activeAccountId, (account) =>
    isAccountDisabledByFocus(account.id),
  );
}
