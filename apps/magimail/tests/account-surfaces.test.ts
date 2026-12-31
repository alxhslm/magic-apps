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
  publishAttentionSurfaces,
  publishDockBadge,
  publishTray,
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
  {
    manager = null,
    events,
    lastActiveAccountId = '',
  }: {
    manager?: { getFocusedAccounts(): AccountConfig[] } | null;
    events?: string[];
    lastActiveAccountId?: string;
  } = {},
) {
  const hooks = {
    updateApplicationMenu: vi.fn(() => events?.push('menu')),
    pushAccountsToSettings: vi.fn((_accounts: AccountConfig[]) => events?.push('settings')),
    updateTrayData: vi.fn(() => events?.push('tray')),
    refreshWidgetCache: vi.fn(() => events?.push('widget')),
    updateDockBadge: vi.fn(() => events?.push('dock')),
    getFocusedArrivals: vi.fn(() => ({ count: 1, incomplete: false })),
    calculateAggregateUnread: vi.fn((list: AccountConfig[]) =>
      list.reduce((sum, a) => sum + a.unreadCount, 0),
    ),
    calculateAggregateBadge: vi.fn((list: AccountConfig[]) =>
      list.reduce((sum, a) => sum + (a.badgeUnreadCount ?? 0), 0),
    ),
    clearAccountPartition: vi.fn(() => events?.push('clear')),
    loadSettings: vi.fn(() => ({ lastActiveAccountId })),
    saveSetting: vi.fn(() => events?.push('save')),
  };
  const context: AccountSurfacesContext = {
    store: { list: () => accounts },
    manager: () => manager,
    restrictedAccounts: new Set<AccountId>(),
    lastWidgetMessages: new Map<AccountId, unknown>(),
    hooks,
  };
  return { context, hooks };
}

beforeEach(() => {
  focus.active = null;
  focus.reload.mockReset();
});

describe('account surfaces in Magimail', () => {
  it('filters store accounts by the active Focus when no manager exists', () => {
    const store = { list: () => [account(ACCOUNT_A), account(ACCOUNT_B)] };
    focus.active = { activeAccountIds: [ACCOUNT_B], disableExcludedAccounts: false };

    expect(focusedAccounts(store, null).map((a) => a.id)).toEqual([ACCOUNT_B]);

    const manager = { getFocusedAccounts: vi.fn(() => [account(ACCOUNT_A)]) };
    expect(focusedAccounts(store, manager).map((a) => a.id)).toEqual([ACCOUNT_A]);
  });

  it('redraws tray, widgets and dock from the focused accounts with no window', () => {
    const accounts = [account(ACCOUNT_A, 2, 2), account(ACCOUNT_B, 5, 5), account(ACCOUNT_C, 3, 1)];
    const { context, hooks } = makeContext(accounts);
    context.restrictedAccounts.add(ACCOUNT_A);
    context.restrictedAccounts.add('account_gone' as AccountId);
    context.lastWidgetMessages.set(ACCOUNT_A, {});
    context.lastWidgetMessages.set('account_gone' as AccountId, {});
    focus.active = { activeAccountIds: [ACCOUNT_A, ACCOUNT_C], disableExcludedAccounts: false };

    refreshAccountSurfaces(context);

    expect(focus.reload).toHaveBeenCalledWith([ACCOUNT_A, ACCOUNT_B, ACCOUNT_C]);
    expect([...context.restrictedAccounts]).toEqual([ACCOUNT_A]);
    expect([...context.lastWidgetMessages.keys()]).toEqual([ACCOUNT_A]);

    // Navigation surfaces list every account; attention surfaces only the focused ones.
    expect(hooks.pushAccountsToSettings).toHaveBeenCalledWith(accounts);
    expect(hooks.updateTrayData).toHaveBeenCalledWith([accounts[0], accounts[2]], 5, {
      isRestricted: true,
    });
    expect(hooks.refreshWidgetCache).toHaveBeenCalledWith([accounts[0], accounts[2]], 5);
    expect(hooks.updateDockBadge).toHaveBeenCalledWith(3, { count: 1, incomplete: false });
  });

  it('publishes tray, widgets and dock together from one entry point', () => {
    const accounts = [account(ACCOUNT_A, 2, 2), account(ACCOUNT_B, 5, 5), account(ACCOUNT_C, 3, 1)];
    const { context, hooks } = makeContext(accounts);
    context.restrictedAccounts.add(ACCOUNT_A);
    const focused = [accounts[0], accounts[2]];

    publishAttentionSurfaces(context, focused, 5);

    expect(hooks.updateTrayData).toHaveBeenCalledWith(focused, 5, { isRestricted: true });
    expect(hooks.refreshWidgetCache).toHaveBeenCalledWith(focused, 5);
    expect(hooks.updateDockBadge).toHaveBeenCalledWith(3, { count: 1, incomplete: false });
  });

  it('publishes tray, widgets and dock together for a successful poll, carrying its state', () => {
    const accounts = [account(ACCOUNT_A, 2, 2), account(ACCOUNT_B, 5, 5)];
    const { context, hooks } = makeContext(accounts);
    context.restrictedAccounts.add(ACCOUNT_B);

    // A successful poll reports the offline flag it alone can see; the restriction flag is
    // still the owner's to read, and all three surfaces are written from here.
    publishAttentionSurfaces(context, accounts, 5, { isOffline: true });

    expect(hooks.updateTrayData).toHaveBeenCalledWith(accounts, 5, {
      isRestricted: true,
      isOffline: true,
    });
    expect(hooks.refreshWidgetCache).toHaveBeenCalledWith(accounts, 5);
    expect(hooks.updateDockBadge).toHaveBeenCalledWith(7, { count: 1, incomplete: false });
  });

  it('writes the tray alone for a tray-only publish, with no widget cache read', () => {
    const accounts = [account(ACCOUNT_A, 2, 2), account(ACCOUNT_B, 5, 5)];
    const { context, hooks } = makeContext(accounts);
    context.restrictedAccounts.add(ACCOUNT_A);

    publishTray(context, accounts, 5, { isOffline: true });

    expect(hooks.updateTrayData).toHaveBeenCalledWith(accounts, 5, {
      isRestricted: true,
      isOffline: true,
    });
    expect(hooks.refreshWidgetCache).not.toHaveBeenCalled();
    expect(hooks.updateDockBadge).not.toHaveBeenCalled();
  });

  it('writes the dock badge alone for an arrival change, so no widget cache is read', () => {
    const accounts = [account(ACCOUNT_A, 2, 2), account(ACCOUNT_B, 5, 5)];
    const { context, hooks } = makeContext(accounts);
    focus.active = { activeAccountIds: [ACCOUNT_A], disableExcludedAccounts: false };

    publishDockBadge(context, { count: 4, incomplete: true });

    // Only the focused accounts' unread counts reach the badge, and the arrivals are the
    // ones the caller reported rather than a second read of the sources.
    expect(hooks.updateDockBadge).toHaveBeenCalledWith(2, { count: 4, incomplete: true });
    expect(hooks.getFocusedArrivals).not.toHaveBeenCalled();
    expect(hooks.updateTrayData).not.toHaveBeenCalled();
    expect(hooks.refreshWidgetCache).not.toHaveBeenCalled();
  });

  it('publishes the attention surfaces for an open window as well as a closed one', () => {
    const accounts = [account(ACCOUNT_A, 2, 2), account(ACCOUNT_B, 5, 5)];
    const manager = { getFocusedAccounts: vi.fn(() => [accounts[0]]) };
    const { context, hooks } = makeContext(accounts, { manager });

    refreshAccountSurfaces(context);

    // One writer of all three surfaces either way: the window's manager no longer
    // refreshes the widget cache behind this path's back.
    expect(hooks.updateTrayData).toHaveBeenCalledWith([accounts[0]], 2, {
      isRestricted: false,
    });
    expect(hooks.refreshWidgetCache).toHaveBeenCalledTimes(1);
    expect(hooks.refreshWidgetCache).toHaveBeenCalledWith([accounts[0]], 2);
    expect(hooks.updateDockBadge).toHaveBeenCalledTimes(1);
    expect(hooks.updateDockBadge).toHaveBeenCalledWith(2, { count: 1, incomplete: false });
  });

  it('prunes the Focus before redrawing surfaces after a removal', () => {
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
    const { context, hooks } = makeContext(remaining, {
      events,
      lastActiveAccountId: ACCOUNT_B,
    });

    handleAccountStoreChange({ type: 'removed', account: removed }, context);

    expect(hooks.clearAccountPartition).toHaveBeenCalledWith(removed);
    expect(hooks.saveSetting).toHaveBeenCalledWith('lastActiveAccountId', '');
    expect(events).toContain('reload');
    expect(events.indexOf('clear')).toBeLessThan(events.indexOf('reload'));
    for (const redraw of ['menu', 'settings', 'tray', 'widget', 'dock']) {
      expect(events).toContain(redraw);
      expect(events.indexOf('reload')).toBeLessThan(events.indexOf(redraw));
    }
    // If the filter had not been pruned first, this would have been an empty list.
    expect(hooks.updateTrayData).toHaveBeenCalledWith(remaining, 0, { isRestricted: false });
  });

  it('clears a removed partition but leaves the window to own the switch', () => {
    const remaining = [account(ACCOUNT_A)];
    const removed = account(ACCOUNT_B);
    const manager = { getFocusedAccounts: () => remaining };
    const { context, hooks } = makeContext(remaining, {
      manager,
      lastActiveAccountId: ACCOUNT_B,
    });

    handleAccountStoreChange({ type: 'removed', account: removed }, context);

    expect(hooks.clearAccountPartition).toHaveBeenCalledWith(removed);
    expect(hooks.saveSetting).not.toHaveBeenCalled();
    expect(focus.reload).not.toHaveBeenCalled();
    expect(hooks.updateApplicationMenu).not.toHaveBeenCalled();
    expect(hooks.pushAccountsToSettings).not.toHaveBeenCalled();
    expect(hooks.updateTrayData).not.toHaveBeenCalled();
    expect(hooks.refreshWidgetCache).not.toHaveBeenCalled();
    expect(hooks.updateDockBadge).not.toHaveBeenCalled();
  });

  it('updates focused surfaces when the Focus changes with the window closed', () => {
    const accounts = [account(ACCOUNT_A, 2, 2), account(ACCOUNT_B, 5, 5)];
    const { context, hooks } = makeContext(accounts);
    focus.active = { activeAccountIds: [ACCOUNT_A], disableExcludedAccounts: false };
    const pushFocusFilterState = vi.fn();

    handleFocusFilterChange(focus.active, {
      manager: () => null,
      refreshAccountSurfaces: () => refreshAccountSurfaces(context),
      pushFocusFilterState,
    });

    expect(hooks.updateTrayData).toHaveBeenCalledWith([accounts[0]], 2, { isRestricted: false });
    expect(hooks.refreshWidgetCache).toHaveBeenCalledWith([accounts[0]], 2);
    expect(hooks.updateDockBadge).toHaveBeenCalledWith(2, { count: 1, incomplete: false });
    expect(pushFocusFilterState).toHaveBeenCalledTimes(1);
  });

  it('hands a Focus change to the open window instead of redrawing app surfaces', () => {
    const manager = {
      setFocusFilter: vi.fn(),
      getFocusedAccounts: vi.fn(() => []),
    };
    const refreshAccountSurfacesSpy = vi.fn();
    const pushFocusFilterState = vi.fn();
    const filter = { activeAccountIds: [ACCOUNT_A], disableExcludedAccounts: true };

    handleFocusFilterChange(filter, {
      manager: () => manager,
      refreshAccountSurfaces: refreshAccountSurfacesSpy,
      pushFocusFilterState,
    });

    expect(manager.setFocusFilter).toHaveBeenCalledWith(filter);
    expect(refreshAccountSurfacesSpy).not.toHaveBeenCalled();
    expect(pushFocusFilterState).toHaveBeenCalledTimes(1);
  });
});

/**
 * `main.ts` cannot be imported here, so the ownership of the attention surfaces is held by
 * reading the sources that used to write them. Each of those owners ran its own tray or
 * widget update from the list it happened to hold, which is how the surfaces came to
 * disagree.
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

  it('routes an unread change in main through the attention publisher', () => {
    const main = source('main.ts');
    expect(main).toMatch(/publishAttentionSurfaces\(/);
    expect(main).not.toMatch(/\bupdateDockBadge\s*\(/);
  });

  it('wires the tray and widget cache once in main, and nowhere else direct', () => {
    const main = source('main.ts');
    const contextStart = main.indexOf('function accountSurfacesContext()');
    const contextEnd = main.indexOf('/** Redraws the app-level surfaces', contextStart);
    expect(contextStart).toBeGreaterThan(-1);
    expect(contextEnd).toBeGreaterThan(contextStart);
    const context = main.slice(contextStart, contextEnd);

    // The hooks are the one adapter the surface owner writes through. The sources exist
    // before the launch pass publishes anything, so neither hook tolerates their absence.
    expect(context).toMatch(
      /updateTrayData: \(accounts, totalUnread, state\) =>\s*getMenuBarManager\(\)\.updateTrayData\(accounts, totalUnread, state\)/,
    );
    // The widget hook resolves the owner before it starts the async read: a throw from
    // inside the promise would be an unhandled rejection, and a check in the read's
    // per-account loop never runs when there are no accounts to loop over.
    expect(context).toMatch(
      /refreshWidgetCache: \(accounts, total\) =>\s*void refreshWidgetCache\(getMailboxSources\(\), accounts, total\)/,
    );
    expect(context).toMatch(
      /getFocusedArrivals: \(\) => getMailboxSources\(\)\.getFocusedArrivals\(\)/,
    );
    expect(context).not.toMatch(/mailboxSources\?\./);

    const widgetCacheWriter = /async function refreshWidgetCache\([\s\S]*?\n}\n/;
    expect(main).toMatch(widgetCacheWriter);
    expect(
      main.match(widgetCacheWriter)?.[0],
      'the widget cache read looks the owner up again inside its promise',
    ).not.toMatch(/getMailboxSources|mailboxSources/);
    const outside = main.replace(widgetCacheWriter, '').replace(context, '');
    expect(outside, 'main.ts writes the tray directly again').not.toMatch(/\bupdateTrayData\b/);
    expect(outside, 'main.ts refreshes the widget cache directly again').not.toMatch(
      /\brefreshWidgetCache\b/,
    );
  });

  it('builds the mailbox sources before the Focus read, and reports the seed after it', () => {
    const main = source('main.ts');
    const built = main.indexOf('mailboxSources = new MailboxSources(');
    const reported = main.indexOf('mailboxSources.reportArrivals()');
    // The first Focus read publishes tray, widgets and badge when a filter is stored, so
    // it has to come after the owner the surface hooks read the arrival counts from. The
    // seed report sits on the other side of that read: it writes the badge from the focused
    // total, and ahead of the read there is no filter to leave the excluded accounts out.
    const firstFocusRead = main.indexOf('startFocusFilterWatcher(');
    expect(built).toBeGreaterThan(-1);
    expect(reported).toBeGreaterThan(built);
    expect(firstFocusRead).toBeGreaterThan(built);
    expect(reported).toBeGreaterThan(firstFocusRead);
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
    expect(failed.match(/publishTray\(/g) ?? []).toHaveLength(3);
    expect(failed).not.toMatch(/publishAttentionSurfaces\(/);
    const succeeded = poll.slice(successStart);
    expect(succeeded).toMatch(/publishAttentionSurfaces\(/);
    expect(succeeded).not.toMatch(/publishTray\(/);
  });
});
