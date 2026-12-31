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
const ACCOUNT_GONE = 'account_gone' as AccountId;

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
      accounts: [
        { id: ACCOUNT_A, name: ACCOUNT_A, disabledByFocus: false },
        { id: ACCOUNT_B, name: ACCOUNT_B, disabledByFocus: false },
        { id: ACCOUNT_C, name: ACCOUNT_C, disabledByFocus: true },
      ],
      activeAccountId: ACCOUNT_B,
    });
  });

  it('switches the open window to the chosen account', () => {
    const manager = { switchAccount: vi.fn() };
    const openWindow = vi.fn();

    switchToMenuAccount(accounts, ACCOUNT_B, manager, openWindow);

    expect(manager.switchAccount).toHaveBeenCalledWith(ACCOUNT_B);
    expect(openWindow).not.toHaveBeenCalled();
  });

  it('opens a window on the chosen account when none exists', () => {
    const openWindow = vi.fn();

    switchToMenuAccount(accounts, ACCOUNT_C, null, openWindow);

    expect(openWindow).toHaveBeenCalledWith(ACCOUNT_C);
  });

  it('ignores an account id that is no longer configured', () => {
    const manager = { switchAccount: vi.fn() };
    const openWindow = vi.fn();

    switchToMenuAccount(accounts, ACCOUNT_GONE, manager, openWindow);
    switchToMenuAccount(accounts, ACCOUNT_GONE, null, openWindow);

    expect(manager.switchAccount).not.toHaveBeenCalled();
    expect(openWindow).not.toHaveBeenCalled();
  });
});
