import type { AccountId } from '@magic-apps/core';
import { describe, it, expect, vi } from 'vitest';
import type { CalendarAccount } from '../src/accounts.js';

vi.mock('../src/focus-filter-manager.js', () => ({
  isAccountDisabledByFocus: (account: CalendarAccount, activeAccountId?: AccountId) =>
    account.id === 'account_work' && account.id !== activeAccountId,
}));

import { accountMenuAccounts, switchToMenuAccount } from '../src/account-menu.js';

const ACCOUNT_A = 'account_personal' as AccountId;
const ACCOUNT_B = 'account_work' as AccountId;
const ACCOUNT_C = 'account_side' as AccountId;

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
    const manager = { switchToIndex: vi.fn() };
    const openWindow = vi.fn();

    switchToMenuAccount(accounts, 1, manager, openWindow);

    expect(manager.switchToIndex).toHaveBeenCalledWith(1);
    expect(openWindow).not.toHaveBeenCalled();
  });

  it('opens a window on the chosen account when none exists', () => {
    const openWindow = vi.fn();

    switchToMenuAccount(accounts, 2, null, openWindow);

    expect(openWindow).toHaveBeenCalledWith(ACCOUNT_C);
  });

  it('ignores a menu index with no account behind it', () => {
    const manager = { switchToIndex: vi.fn() };
    const openWindow = vi.fn();

    switchToMenuAccount(accounts, 9, manager, openWindow);
    switchToMenuAccount(accounts, -1, null, openWindow);

    expect(manager.switchToIndex).not.toHaveBeenCalled();
    expect(openWindow).not.toHaveBeenCalled();
  });
});
