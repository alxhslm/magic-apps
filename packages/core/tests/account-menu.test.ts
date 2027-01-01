import { describe, it, expect, vi } from 'vitest';

import type { AccountId } from '../src/account.js';
import { accountMenuAccounts, switchToMenuAccount } from '../src/account-menu.js';

const ACCOUNT_A = 'account_a' as AccountId;
const ACCOUNT_B = 'account_b' as AccountId;

const accounts = [
  { id: ACCOUNT_A, name: 'Alpha', extra: true },
  { id: ACCOUNT_B, name: 'Beta', extra: false },
];

describe('accountMenuAccounts', () => {
  it('builds the shared row shape with each app deciding the disabled flag', () => {
    expect(
      accountMenuAccounts(accounts, ACCOUNT_A, (account, active) => account.id !== active),
    ).toEqual({
      accounts: [
        { id: ACCOUNT_A, name: 'Alpha', disabledByFocus: false },
        { id: ACCOUNT_B, name: 'Beta', disabledByFocus: true },
      ],
      activeAccountId: ACCOUNT_A,
    });
  });
});

describe('switchToMenuAccount', () => {
  it('switches the open window to the chosen account', () => {
    const manager = { switchAccount: vi.fn() };
    const openWindow = vi.fn();

    switchToMenuAccount(() => accounts, ACCOUNT_B, manager, openWindow);

    expect(manager.switchAccount).toHaveBeenCalledWith(ACCOUNT_B);
    expect(openWindow).not.toHaveBeenCalled();
  });

  it('opens a window when none exists', () => {
    const openWindow = vi.fn();

    switchToMenuAccount(() => accounts, ACCOUNT_A, null, openWindow);

    expect(openWindow).toHaveBeenCalledWith(ACCOUNT_A);
  });

  it('ignores an account removed after the menu was built', () => {
    const manager = { switchAccount: vi.fn() };
    const openWindow = vi.fn();

    switchToMenuAccount(() => accounts.slice(0, 1), ACCOUNT_B, manager, openWindow);

    expect(manager.switchAccount).not.toHaveBeenCalled();
    expect(openWindow).not.toHaveBeenCalled();
  });
});
