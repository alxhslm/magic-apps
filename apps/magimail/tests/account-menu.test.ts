import type { AccountConfig, AccountId } from '@magic-apps/core';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const focus = vi.hoisted(() => ({ disabled: new Set<string>() }));

vi.mock('../src/focus-filter-manager.js', () => ({
  isAccountDisabledByFocus: (accountId: AccountId) => focus.disabled.has(accountId),
}));

import { accountMenuAccounts, switchToMenuAccount } from '../src/account-menu.js';

const ACCOUNT_A = 'account_a' as AccountId;
const ACCOUNT_B = 'account_b' as AccountId;
const ACCOUNT_C = 'account_c' as AccountId;

const accounts: AccountConfig[] = [ACCOUNT_A, ACCOUNT_B, ACCOUNT_C].map((id) => ({
  id,
  name: id,
  partition: `persist:${id}`,
  color: '#111111',
  unreadCount: 0,
}));

beforeEach(() => {
  focus.disabled.clear();
});

describe('account menu wiring in Magimail', () => {
  it('lists every account and marks only the Focus-disabled ones', () => {
    focus.disabled.add(ACCOUNT_C);

    expect(accountMenuAccounts(accounts, ACCOUNT_B)).toEqual({
      accountNames: [ACCOUNT_A, ACCOUNT_B, ACCOUNT_C],
      disabledAccountIndices: [2],
      activeAccountIndex: 1,
    });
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
