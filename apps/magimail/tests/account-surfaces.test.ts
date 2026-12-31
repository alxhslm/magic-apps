import type { AccountConfig, AccountId } from '@magic-apps/core';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';

type Filter = { activeAccountIds: AccountId[]; disableExcludedAccounts: boolean } | null;

const focus = vi.hoisted(() => ({
  active: null as Filter,
  reload: vi.fn<(liveAccountIds: readonly AccountId[]) => void>(),
}));

vi.mock('../src/focus-filter-manager.js', () => ({
  filterAccountsByFocus: <T extends { id: AccountId }>(
    accounts: readonly T[],
    filter: Filter,
  ): T[] => {
    if (!filter || filter.activeAccountIds.length === 0) return [...accounts];
    return accounts.filter((account) => filter.activeAccountIds.includes(account.id));
  },
  getActiveFocusFilter: () => focus.active,
  reloadFocusFilter: (liveAccountIds: readonly AccountId[]) => focus.reload(liveAccountIds),
}));

import {
  focusedAccounts,
  handleAccountStoreChange,
  handleFocusFilterChange,
  refreshAccountSurfaces,
  type AccountSurfacesContext,
} from '../src/account-surfaces.js';

const ACCOUNT_A = 'account_a' as AccountId;
const ACCOUNT_B = 'account_b' as AccountId;
const ACCOUNT_C = 'account_c' as AccountId;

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

function makeContext(
  accounts: AccountConfig[],
  { events, lastActiveAccountId = '' }: { events?: string[]; lastActiveAccountId?: string } = {},
) {
  const attention = {
    forgetAccounts: vi.fn(() => events?.push('forget')),
    publishAttention: vi.fn(() => events?.push('publish')),
  };
  const navigation = {
    updateApplicationMenu: vi.fn(() => events?.push('menu')),
    pushAccounts: vi.fn(() => events?.push('settings')),
    pushFocusFilterState: vi.fn(() => events?.push('focusState')),
  };
  const lifecycle = { clearAccountPartition: vi.fn(() => events?.push('clear')) };
  const settings = {
    loadSettings: vi.fn(() => ({ lastActiveAccountId })),
    saveSetting: vi.fn(() => events?.push('save')),
  };
  const context: AccountSurfacesContext = {
    store: { list: () => accounts },
    attention,
    navigation,
    lifecycle,
    settings,
  };
  return { context, attention, navigation, lifecycle, settings };
}

beforeEach(() => {
  focus.active = null;
  focus.reload.mockReset();
});

describe('account surfaces in Magimail', () => {
  it('filters store accounts by the active Focus when no window exists', () => {
    const store = { list: () => [account(ACCOUNT_A), account(ACCOUNT_B)] };
    focus.active = { activeAccountIds: [ACCOUNT_B], disableExcludedAccounts: false };

    expect(focusedAccounts(store, null).map((a) => a.id)).toEqual([ACCOUNT_B]);

    const manager = { getFocusedAccounts: vi.fn(() => [account(ACCOUNT_A)]) };
    expect(focusedAccounts(store, manager).map((a) => a.id)).toEqual([ACCOUNT_A]);
  });

  it('redraws tray, widgets and dock from the focused accounts with no window', () => {
    const accounts = [account(ACCOUNT_A, 2, 2), account(ACCOUNT_B, 5, 5), account(ACCOUNT_C, 3, 1)];
    const { context, attention, navigation } = makeContext(accounts);
    focus.active = { activeAccountIds: [ACCOUNT_A, ACCOUNT_C], disableExcludedAccounts: false };

    refreshAccountSurfaces(context, null);

    expect(attention.forgetAccounts).toHaveBeenCalledWith([ACCOUNT_A, ACCOUNT_B, ACCOUNT_C]);
    expect(focus.reload).toHaveBeenCalledWith([ACCOUNT_A, ACCOUNT_B, ACCOUNT_C]);

    // Navigation surfaces list every account; attention surfaces only the focused ones.
    expect(navigation.pushAccounts).toHaveBeenCalledWith(accounts);
    expect(attention.publishAttention).toHaveBeenCalledWith([accounts[0], accounts[2]], 5);
  });

  it('publishes the attention surfaces for an open window as well as a closed one', () => {
    const accounts = [account(ACCOUNT_A, 2, 2), account(ACCOUNT_B, 5, 5)];
    const manager = { getFocusedAccounts: vi.fn(() => [accounts[0]]) };
    const { context, attention } = makeContext(accounts);

    refreshAccountSurfaces(context, manager);

    expect(attention.publishAttention).toHaveBeenCalledWith([accounts[0]], 2);
  });

  it('clears the removed account state and prunes the Focus before redrawing surfaces', () => {
    const removed = account(ACCOUNT_B);
    const remaining = [account(ACCOUNT_A)];
    const events: string[] = [];
    focus.active = { activeAccountIds: [ACCOUNT_B], disableExcludedAccounts: false };
    focus.reload.mockImplementation((live) => {
      events.push('reload');
      expect(live).toEqual([ACCOUNT_A]);
      // A real prune drops the removed account and therefore clears the filter.
      focus.active = null;
    });
    const { context, attention, navigation, lifecycle, settings } = makeContext(remaining, {
      events,
      lastActiveAccountId: ACCOUNT_B,
    });

    handleAccountStoreChange({ type: 'removed', account: removed }, context, null);

    expect(lifecycle.clearAccountPartition).toHaveBeenCalledWith(removed);
    expect(settings.saveSetting).toHaveBeenCalledWith('lastActiveAccountId', '');
    expect(attention.forgetAccounts).toHaveBeenCalledWith([ACCOUNT_A]);
    expect(events).toContain('reload');
    expect(events.indexOf('clear')).toBeLessThan(events.indexOf('forget'));
    expect(events.indexOf('forget')).toBeLessThan(events.indexOf('reload'));
    for (const redraw of ['menu', 'settings', 'publish']) {
      expect(events).toContain(redraw);
      expect(events.indexOf('reload')).toBeLessThan(events.indexOf(redraw));
    }
    expect(navigation.pushAccounts).toHaveBeenCalledWith(remaining);
    // If the filter had not been pruned first, this would have been an empty list.
    expect(attention.publishAttention).toHaveBeenCalledWith(remaining, 0);
  });

  it('clears a removed partition but leaves the window to own the switch', () => {
    const remaining = [account(ACCOUNT_A)];
    const removed = account(ACCOUNT_B);
    const manager = { getFocusedAccounts: () => remaining };
    const { context, attention, navigation, lifecycle, settings } = makeContext(remaining, {
      lastActiveAccountId: ACCOUNT_B,
    });

    handleAccountStoreChange({ type: 'removed', account: removed }, context, manager);

    expect(lifecycle.clearAccountPartition).toHaveBeenCalledWith(removed);
    expect(settings.saveSetting).not.toHaveBeenCalled();
    expect(focus.reload).not.toHaveBeenCalled();
    expect(navigation.updateApplicationMenu).not.toHaveBeenCalled();
    expect(navigation.pushAccounts).not.toHaveBeenCalled();
    expect(attention.forgetAccounts).not.toHaveBeenCalled();
    expect(attention.publishAttention).not.toHaveBeenCalled();
  });

  it('updates focused surfaces when the Focus changes with the window closed', () => {
    const accounts = [account(ACCOUNT_A, 2, 2), account(ACCOUNT_B, 5, 5)];
    const { context, attention, navigation } = makeContext(accounts);
    focus.active = { activeAccountIds: [ACCOUNT_A], disableExcludedAccounts: false };

    handleFocusFilterChange(focus.active, context, null);

    expect(attention.publishAttention).toHaveBeenCalledWith([accounts[0]], 2);
    expect(navigation.pushFocusFilterState).toHaveBeenCalledTimes(1);
  });

  it('hands a Focus change to the open window instead of redrawing app surfaces', () => {
    const accounts = [account(ACCOUNT_A), account(ACCOUNT_B)];
    const manager = {
      setFocusFilter: vi.fn(),
      getFocusedAccounts: vi.fn(() => []),
    };
    const { context, attention, navigation } = makeContext(accounts);
    const filter = { activeAccountIds: [ACCOUNT_A], disableExcludedAccounts: true };

    handleFocusFilterChange(filter, context, manager);

    expect(manager.setFocusFilter).toHaveBeenCalledWith(filter);
    expect(attention.publishAttention).not.toHaveBeenCalled();
    expect(navigation.pushFocusFilterState).toHaveBeenCalledTimes(1);
  });
});

/**
 * `main.ts` cannot be imported here, so the ownership of the attention surfaces is held by
 * reading the sources that write them.
 */
describe('single ownership of the attention surfaces', () => {
  const source = (relPath: string) =>
    readFileSync(path.resolve(__dirname, '../src', relPath), 'utf8');

  it('keeps the dock badge write out of the window manager and mailbox sources', () => {
    for (const file of ['accounts-manager.ts', 'mailbox/mailbox-sources.ts']) {
      expect(source(file), `${file} writes the dock badge itself again`).not.toMatch(
        /updateDockBadge\s*\(/,
      );
      expect(source(file), `${file} imports the dock badge writer again`).not.toMatch(
        /\bupdateDockBadge\b/,
      );
    }
  });

  it('routes an unread change in main through the attention owner', () => {
    const main = source('main.ts');
    expect(main).toMatch(/accountAttention\.publishAttention\(/);
    expect(main).not.toMatch(/\bupdateDockBadge\s*\(/);
  });

  it('wires the tray and widget cache once in the attention owner, and nowhere else direct', () => {
    const main = source('main.ts');
    const attentionSource = source('account-attention.ts');
    expect(attentionSource).toMatch(/getMenuBarManager\(\)\.updateTrayData\(/);
    expect(attentionSource).toMatch(/void this\.refreshWidgetCache\(/);
    expect(main).not.toMatch(/\bupdateTrayData\b/);
    expect(main).not.toMatch(/\brefreshWidgetCache\b/);
  });

  it('publishes the tray alone from failed polls and all three surfaces from a successful one', () => {
    const main = source('main.ts');
    const pollStart = main.indexOf('function handlePollResult(');
    const pollEnd = main.indexOf('async function sendTrayMessages', pollStart);
    expect(pollStart).toBeGreaterThan(-1);
    expect(pollEnd).toBeGreaterThan(pollStart);
    const poll = main.slice(pollStart, pollEnd);
    const successStart = poll.indexOf('const applied =');
    expect(successStart).toBeGreaterThan(-1);

    const failed = poll.slice(0, successStart);
    expect(failed.match(/accountAttention\.publishTray\(/g) ?? []).toHaveLength(3);
    expect(failed).not.toMatch(/accountAttention\.publishAttention\(/);
    const succeeded = poll.slice(successStart);
    expect(succeeded).toMatch(/accountAttention\.publishAttention\(/);
    expect(succeeded).not.toMatch(/accountAttention\.publishTray\(/);
  });
});
