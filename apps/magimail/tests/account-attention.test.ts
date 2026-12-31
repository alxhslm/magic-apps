import type { AccountConfig, AccountId } from '@magic-apps/core';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const widgets = vi.hoisted(() => ({
  writeWidgetCache: vi.fn(() => true),
  buildWidgetCache: vi.fn((accounts: AccountConfig[], totalUnread: number) => ({
    accounts,
    totalUnread,
  })),
}));

vi.mock('../src/widget-cache.js', () => ({
  buildWidgetCache: widgets.buildWidgetCache,
  writeWidgetCache: widgets.writeWidgetCache,
}));
vi.mock('../src/native-widgets.js', () => ({
  appGroupContainerPath: () => '/tmp/widget-cache.json',
  reloadNativeWidgets: vi.fn(),
}));

import { AccountAttention } from '../src/account-attention.js';

const ACCOUNT_A = 'account_a' as AccountId;
const ACCOUNT_B = 'account_b' as AccountId;

function account(id: AccountId, unreadCount = 0, badgeUnreadCount = 0): AccountConfig {
  return {
    id,
    name: id,
    partition: `persist:${id}`,
    color: '#111111',
    unreadCount,
    badgeUnreadCount,
  };
}

beforeEach(() => {
  widgets.writeWidgetCache.mockClear();
  widgets.buildWidgetCache.mockClear();
});

function makeAttention() {
  const menuBar = { updateTrayData: vi.fn() };
  const sources = {
    getFocusedArrivals: vi.fn(() => ({ count: 2, incomplete: false })),
    getMailboxSource: vi.fn(() => ({
      getRecentMessages: vi.fn(async () => []),
    })),
  };
  const writeDockBadge = vi.fn();
  const attention = new AccountAttention(
    () => menuBar,
    () => sources,
    writeDockBadge,
  );
  return { attention, menuBar, sources, writeDockBadge };
}

describe('AccountAttention', () => {
  it('writes tray, widget cache and dock badge together with the restriction flag', async () => {
    const { attention, menuBar, writeDockBadge } = makeAttention();
    const focused = [account(ACCOUNT_A, 2, 2), account(ACCOUNT_B, 5, 5)];

    attention.markRestricted(ACCOUNT_A);
    attention.publishAttention(focused, 7, { isOffline: true });

    expect(menuBar.updateTrayData).toHaveBeenCalledWith(focused, 7, {
      isOffline: true,
      isRestricted: true,
    });
    await vi.waitFor(() => expect(widgets.writeWidgetCache).toHaveBeenCalledTimes(1));
    expect(writeDockBadge).toHaveBeenCalledWith(7, { count: 2, incomplete: false });
  });

  it('writes the tray alone for a tray-only publish', () => {
    const { attention, menuBar, writeDockBadge } = makeAttention();
    const focused = [account(ACCOUNT_A, 2, 2)];

    attention.publishTray(focused, 2);

    expect(menuBar.updateTrayData).toHaveBeenCalledWith(focused, 2, { isRestricted: false });
    expect(widgets.writeWidgetCache).not.toHaveBeenCalled();
    expect(writeDockBadge).not.toHaveBeenCalled();
  });

  it('drops restriction and poll-log state for accounts that are no longer configured', () => {
    const { attention } = makeAttention();

    attention.markRestricted(ACCOUNT_B);
    expect(attention.rememberPollApplied(ACCOUNT_B, 3)).toBe(true);
    attention.forgetAccounts([ACCOUNT_A]);

    expect(attention.hasRestrictedAccounts()).toBe(false);
    // Remembering the same total again logs at info only if the entry was really dropped.
    expect(attention.rememberPollApplied(ACCOUNT_B, 3)).toBe(true);
  });
});
