import type { AccountId } from '../src/account.js';
import { describe, it, expect } from 'vitest';
import {
  ACCOUNT_COLORS,
  calculateAggregateUnread,
  findAccountByIdOrEmail,
  newAccountId,
  nextAccountColor,
  parseAccountId,
  updateAccountUnread,
  updateAccountAuth,
  type AccountConfig,
} from '../src/account.js';

describe('Multi-Account Utilities', () => {
  it('mints each new account a unique opaque id', () => {
    const a = newAccountId();
    const b = newAccountId();
    expect(a).not.toBe(b);
    // `account_` plus a uuid: no timestamp, no counter, so a deletion or a restart
    // cannot hand a later account an id an earlier one had.
    expect(a).toMatch(/^account_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it('parses a non-empty account id at a boundary and rejects the rest', () => {
    expect(parseAccountId(' account_1 ')).toBe('account_1');
    expect(parseAccountId('account_1')).toBe('account_1');
    expect(parseAccountId('')).toBeUndefined();
    expect(parseAccountId('   ')).toBeUndefined();
    expect(parseAccountId(undefined)).toBeUndefined();
    expect(parseAccountId(null)).toBeUndefined();
    expect(parseAccountId(42)).toBeUndefined();
    expect(parseAccountId(newAccountId())).toBeDefined();
  });

  it('gives each new account the first starting colour nothing uses', () => {
    expect(nextAccountColor([])).toBe(ACCOUNT_COLORS[0]);
    expect(nextAccountColor([{ color: ACCOUNT_COLORS[0] }])).toBe(ACCOUNT_COLORS[1]);
    // A colour freed by a removal is handed out before one already in use, and
    // the palette wraps rather than running out.
    expect(nextAccountColor([{ color: ACCOUNT_COLORS[1] }])).toBe(ACCOUNT_COLORS[0]);
    const all = ACCOUNT_COLORS.map((color) => ({ color }));
    expect(nextAccountColor(all)).toBe(ACCOUNT_COLORS[0]);
  });

  it('calculates aggregate unread email count accurately', () => {
    const testAccounts: AccountConfig[] = [
      { id: 'acc_1' as AccountId, name: 'Work', partition: 'p1', color: '#3b82f6', unreadCount: 5 },
      {
        id: 'acc_2' as AccountId,
        name: 'Personal',
        partition: 'p2',
        color: '#a855f7',
        unreadCount: 2,
      },
      {
        id: 'acc_3' as AccountId,
        name: 'Side Project',
        partition: 'p3',
        color: '#10b981',
        unreadCount: 0,
      },
    ];

    expect(calculateAggregateUnread(testAccounts)).toBe(7);
  });

  it('handles empty or zero unread accounts', () => {
    expect(calculateAggregateUnread([])).toBe(0);
    expect(calculateAggregateUnread([])).toBe(0);
  });

  it('updates unread count for specific account', () => {
    const accounts: AccountConfig[] = [
      {
        id: 'acc_1' as AccountId,
        name: 'Personal',
        partition: 'p1',
        color: '#a855f7',
        unreadCount: 0,
      },
      { id: 'acc_2' as AccountId, name: 'Work', partition: 'p2', color: '#3b82f6', unreadCount: 0 },
    ];
    const updated = updateAccountUnread(accounts, 'acc_2' as AccountId, 14);
    expect(updated.find((a) => a.id === 'acc_2')?.unreadCount).toBe(14);
    expect(updated.find((a) => a.id === 'acc_1')?.unreadCount).toBe(0);
    expect(calculateAggregateUnread(updated)).toBe(14);
  });

  it('updates authentication-required status for specific account', () => {
    const accounts: AccountConfig[] = [
      {
        id: 'acc_1' as AccountId,
        name: 'Personal',
        partition: 'p1',
        color: '#a855f7',
        unreadCount: 0,
      },
      { id: 'acc_2' as AccountId, name: 'Work', partition: 'p2', color: '#3b82f6', unreadCount: 0 },
    ];
    const updated = updateAccountAuth(accounts, 'acc_2' as AccountId, true);
    expect(updated.find((a) => a.id === 'acc_2')?.needsAuth).toBe(true);
    expect(updated.find((a) => a.id === 'acc_1')?.needsAuth).toBeUndefined();

    const cleared = updateAccountAuth(updated, 'acc_2' as AccountId, false);
    expect(cleared.find((a) => a.id === 'acc_2')?.needsAuth).toBe(false);
  });

  it('resolves accounts by id or case-insensitive email', () => {
    const accounts: AccountConfig[] = [
      {
        id: 'acc_1' as AccountId,
        name: 'Personal',
        partition: 'p1',
        color: '#a855f7',
        unreadCount: 0,
        email: 'alex.personal@gmail.com',
      },
      {
        id: 'acc_2' as AccountId,
        name: 'Work',
        partition: 'p2',
        color: '#3b82f6',
        unreadCount: 0,
        email: 'alex@corp.com',
      },
    ];

    expect(findAccountByIdOrEmail(accounts, 'acc_1')?.name).toBe('Personal');
    expect(findAccountByIdOrEmail(accounts, 'alex@corp.com')?.id).toBe('acc_2');
    expect(findAccountByIdOrEmail(accounts, 'ALEX.PERSONAL@GMAIL.COM')?.id).toBe('acc_1');
    expect(findAccountByIdOrEmail(accounts, 'unknown@example.com')).toBeUndefined();
    expect(findAccountByIdOrEmail(accounts, undefined)).toBeUndefined();
  });
});
