import type { AccountId } from '@magic-apps/core';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { CalendarAccount } from '../src/accounts.js';

const focus = vi.hoisted(() => ({
  reload: vi.fn<(liveAccountIds: readonly AccountId[]) => void>(),
}));

vi.mock('../src/focus-filter-manager.js', () => ({
  reloadFocusFilter: (liveAccountIds: readonly AccountId[]) => focus.reload(liveAccountIds),
}));

import {
  handleAccountStoreChange,
  handleFocusFilterChange,
  publishDockBadge,
  type AccountSurfacesContext,
} from '../src/account-surfaces.js';

const ACCOUNT_A = 'account_a' as AccountId;
const ACCOUNT_B = 'account_b' as AccountId;

function account(id: AccountId): CalendarAccount {
  return { id, name: id, partition: `persist:${id}`, color: '#111111' };
}

function makeContext(
  accounts: CalendarAccount[],
  { events, lastActiveAccountId = '' }: { events?: string[]; lastActiveAccountId?: string } = {},
) {
  const calendar = {
    forgetAccount: vi.fn(() => events?.push('forgetCalendar')),
    syncPollers: vi.fn(() => events?.push('pollers')),
    applyFocusFilter: vi.fn(() => events?.push('calendar')),
  };
  const menuBar = { updateAccounts: vi.fn(() => events?.push('menuBar')) };
  const sidebar = { updateAccounts: vi.fn(() => events?.push('sidebar')) };
  const settings = {
    forgetAccountSettings: vi.fn(() => events?.push('forgetSettings')),
    pushAccountsToSettings: vi.fn(() => events?.push('settings')),
    pushSettings: vi.fn(() => events?.push('pushSettings')),
  };
  const menu = { apply: vi.fn(() => events?.push('menu')) };
  const dock = { update: vi.fn(() => events?.push('dock')) };
  const lifecycle = { clearAccountPartition: vi.fn(() => events?.push('clear')) };
  const activeAccount = {
    loadLastActiveAccountId: () => lastActiveAccountId,
    saveLastActiveAccountId: vi.fn(() => events?.push('save')),
  };
  const context: AccountSurfacesContext = {
    store: { list: () => accounts },
    calendar,
    menuBar,
    sidebar,
    settings,
    menu,
    dock,
    lifecycle,
    activeAccount,
  };
  return { context, calendar, menuBar, sidebar, settings, menu, dock, lifecycle, activeAccount };
}

beforeEach(() => {
  focus.reload.mockReset();
});

describe('account surfaces in Magical', () => {
  it('prunes the Focus before redrawing surfaces after a removal with no window', () => {
    const remaining = [account(ACCOUNT_A)];
    const removed = account(ACCOUNT_B);
    const events: string[] = [];
    focus.reload.mockImplementation(() => events.push('reload'));
    const { context, calendar, menuBar, sidebar, settings, lifecycle, activeAccount } = makeContext(
      remaining,
      {
        events,
        lastActiveAccountId: ACCOUNT_B,
      },
    );

    handleAccountStoreChange({ type: 'removed', account: removed }, context, false);

    expect(focus.reload).toHaveBeenCalledWith([ACCOUNT_A]);
    expect(settings.forgetAccountSettings).toHaveBeenCalledWith(new Set([ACCOUNT_A]));
    expect(calendar.forgetAccount).toHaveBeenCalledWith(ACCOUNT_B);
    expect(lifecycle.clearAccountPartition).toHaveBeenCalledWith(removed);
    expect(activeAccount.saveLastActiveAccountId).toHaveBeenCalledWith('');
    expect(settings.forgetAccountSettings).toHaveBeenCalledTimes(1);
    expect(events).toContain('reload');
    for (const redraw of ['menuBar', 'sidebar', 'pollers', 'settings', 'menu']) {
      expect(events).toContain(redraw);
      expect(events.indexOf('reload')).toBeLessThan(events.indexOf(redraw));
    }
    expect(menuBar.updateAccounts).toHaveBeenCalledWith(remaining);
    expect(sidebar.updateAccounts).toHaveBeenCalledWith(remaining);
    expect(settings.pushAccountsToSettings).toHaveBeenCalledWith(remaining);
  });

  it('leaves the remembered account alone when an open window owns the switch', () => {
    const remaining = [account(ACCOUNT_A)];
    const removed = account(ACCOUNT_B);
    const { context, lifecycle, activeAccount } = makeContext(remaining, {
      lastActiveAccountId: ACCOUNT_B,
    });

    handleAccountStoreChange({ type: 'removed', account: removed }, context, true);

    expect(activeAccount.saveLastActiveAccountId).not.toHaveBeenCalled();
    expect(lifecycle.clearAccountPartition).toHaveBeenCalledWith(removed);
  });

  it('applies a Focus change through the calendar service and redraws menu and settings', () => {
    const events: string[] = [];
    const { context, calendar, menu, settings } = makeContext([account(ACCOUNT_A)], { events });

    handleFocusFilterChange(context);

    expect(calendar.applyFocusFilter).toHaveBeenCalledTimes(1);
    expect(menu.apply).toHaveBeenCalledTimes(1);
    expect(settings.pushSettings).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['calendar', 'menu', 'pushSettings']);
  });

  it('writes the dock badge through the account surface owner', () => {
    const { context, dock } = makeContext([account(ACCOUNT_A)]);

    publishDockBadge(context, 3);

    expect(dock.update).toHaveBeenCalledWith(3);
    expect(dock.update).toHaveBeenCalledTimes(1);
  });
});

/**
 * `main.ts` cannot be imported here, so the dock badge ownership is pinned by reading the
 * sources: CalendarService reports a count and main routes it through account-surfaces.
 */
describe('single ownership of the dock badge', () => {
  const source = (relPath: string) =>
    readFileSync(path.resolve(__dirname, '../src', relPath), 'utf8');

  it('keeps dock badge writing out of CalendarService', () => {
    expect(source('calendar-service.ts')).not.toMatch(/\bupdateDockBadge\b/);
  });

  it('routes the calendar service badge report through the surface publisher', () => {
    const main = source('main.ts');
    expect(main).toMatch(/calendarService\.onDockBadgeChanged = handleDockBadgeChanged/);
    expect(main).not.toMatch(/\bupdateDockBadge\s*\(/);
  });
});
