import type { AccountId } from '@magic-apps/core';
import { describe, it, expect, vi } from 'vitest';
import type { CalendarAccount } from '../../../src/main/owners/accounts/accounts.js';

vi.mock('../../../src/main/owners/focus-filter/focus-filter-manager.js', () => ({
  isAccountDisabledByFocus: (account: CalendarAccount, activeAccountId?: AccountId) =>
    account.id === 'account_work' && account.id !== activeAccountId,
}));

import {
  accountMenuAccounts,
  switchToMenuAccount,
} from '../../../src/main/surfaces/account-menu.js';

const ACCOUNT_A = 'account_personal' as AccountId;
const ACCOUNT_B = 'account_work' as AccountId;
const ACCOUNT_C = 'account_side' as AccountId;
const ACCOUNT_GONE = 'account_gone' as AccountId;

const accounts: CalendarAccount[] = [ACCOUNT_A, ACCOUNT_B, ACCOUNT_C].map((id) => ({
  id,
  name: id,
  partition: `persist:${id}`,
  color: '#111111',
}));

describe('account menu wiring in Magical', () => {
  it('lists every account and disables a Focus-blocked account except the active one', () => {
    expect(accountMenuAccounts(accounts, ACCOUNT_A)).toEqual({
      accounts: [
        { id: ACCOUNT_A, name: ACCOUNT_A, disabledByFocus: false },
        { id: ACCOUNT_B, name: ACCOUNT_B, disabledByFocus: true },
        { id: ACCOUNT_C, name: ACCOUNT_C, disabledByFocus: false },
      ],
      activeAccountId: ACCOUNT_A,
    });

    expect(accountMenuAccounts(accounts, ACCOUNT_B).accounts[1].disabledByFocus).toBe(false);
  });

  it('switches the open window to the chosen account', () => {
    const manager = { switchAccount: vi.fn() };
    const openWindow = vi.fn();

    switchToMenuAccount(() => accounts, ACCOUNT_B, manager, openWindow);

    expect(manager.switchAccount).toHaveBeenCalledWith(ACCOUNT_B);
    expect(openWindow).not.toHaveBeenCalled();
  });

  it('opens a window on the chosen account when none exists', () => {
    const openWindow = vi.fn();

    switchToMenuAccount(() => accounts, ACCOUNT_C, null, openWindow);

    expect(openWindow).toHaveBeenCalledWith(ACCOUNT_C);
  });

  it('ignores an account id that is no longer configured', () => {
    const manager = { switchAccount: vi.fn() };
    const openWindow = vi.fn();

    switchToMenuAccount(() => accounts, ACCOUNT_GONE, manager, openWindow);
    switchToMenuAccount(() => accounts, ACCOUNT_GONE, null, openWindow);

    expect(manager.switchAccount).not.toHaveBeenCalled();
    expect(openWindow).not.toHaveBeenCalled();
  });

  it('ignores a click for an account removed after the menu was built', () => {
    // The rows come from the accounts as they stand when the menu is built, and the
    // menu item still names the account after it has gone.
    let configured = [...accounts];
    const menu = accountMenuAccounts(configured, ACCOUNT_A);
    const manager = { switchAccount: vi.fn() };
    const openWindow = vi.fn();
    const onSwitchAccount = (accountId: AccountId) =>
      switchToMenuAccount(() => configured, accountId, manager, openWindow);

    configured = configured.filter((account) => account.id !== ACCOUNT_B);

    onSwitchAccount(menu.accounts[1].id);
    expect(manager.switchAccount).not.toHaveBeenCalled();

    // No window to switch: the removed account opens none either.
    switchToMenuAccount(() => configured, menu.accounts[1].id, null, openWindow);
    expect(openWindow).not.toHaveBeenCalled();
  });
});
