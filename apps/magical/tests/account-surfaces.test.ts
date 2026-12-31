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
  {
    manager = null,
    events,
    lastActiveAccountId = '',
  }: {
    manager?: object | null;
    events?: string[];
    lastActiveAccountId?: string;
  } = {},
) {
  const hooks = {
    forgetAccountSettings: vi.fn(() => events?.push('forgetSettings')),
    forgetCalendarAccount: vi.fn(() => events?.push('forgetCalendar')),
    clearAccountPartition: vi.fn(() => events?.push('clear')),
    updateMenuBarAccounts: vi.fn(() => events?.push('menuBar')),
    updateSidebarAccounts: vi.fn(() => events?.push('sidebar')),
    syncPollers: vi.fn(() => events?.push('pollers')),
    pushAccountsToSettings: vi.fn(() => events?.push('settings')),
    applyMenu: vi.fn(() => events?.push('menu')),
    updateDockBadge: vi.fn(() => events?.push('dock')),
  };
  const context: AccountSurfacesContext = {
    store: { list: () => accounts },
    manager: () => manager,
    loadLastActiveAccountId: () => lastActiveAccountId,
    saveLastActiveAccountId: vi.fn(() => events?.push('save')),
    hooks,
  };
  return { context, hooks };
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
    const { context, hooks } = makeContext(remaining, {
      events,
      lastActiveAccountId: ACCOUNT_B,
    });

    handleAccountStoreChange({ type: 'removed', account: removed }, context);

    expect(focus.reload).toHaveBeenCalledWith([ACCOUNT_A]);
    expect(hooks.forgetAccountSettings).toHaveBeenCalledWith(new Set([ACCOUNT_A]));
    expect(hooks.forgetCalendarAccount).toHaveBeenCalledWith(ACCOUNT_B);
    expect(hooks.clearAccountPartition).toHaveBeenCalledWith(removed);
    expect(context.saveLastActiveAccountId).toHaveBeenCalledWith('');
    expect(hooks.forgetAccountSettings).toHaveBeenCalledTimes(1);
    expect(events).toContain('reload');
    for (const redraw of ['menuBar', 'sidebar', 'pollers', 'settings', 'menu']) {
      expect(events).toContain(redraw);
      expect(events.indexOf('reload')).toBeLessThan(events.indexOf(redraw));
    }
    expect(hooks.updateMenuBarAccounts).toHaveBeenCalledWith(remaining);
    expect(hooks.updateSidebarAccounts).toHaveBeenCalledWith(remaining);
    expect(hooks.pushAccountsToSettings).toHaveBeenCalledWith(remaining);
  });

  it('leaves the remembered account alone when an open window owns the switch', () => {
    const remaining = [account(ACCOUNT_A)];
    const removed = account(ACCOUNT_B);
    const { context, hooks } = makeContext(remaining, {
      manager: {},
      lastActiveAccountId: ACCOUNT_B,
    });

    handleAccountStoreChange({ type: 'removed', account: removed }, context);

    expect(context.saveLastActiveAccountId).not.toHaveBeenCalled();
    expect(hooks.clearAccountPartition).toHaveBeenCalledWith(removed);
  });

  it('applies a Focus change through the calendar service and redraws menu and settings', () => {
    const events: string[] = [];
    const context = {
      applyCalendarFocusFilter: vi.fn(() => events.push('calendar')),
      applyMenu: vi.fn(() => events.push('menu')),
      pushSettings: vi.fn(() => events.push('settings')),
    };

    handleFocusFilterChange(context);

    expect(context.applyCalendarFocusFilter).toHaveBeenCalledTimes(1);
    expect(context.applyMenu).toHaveBeenCalledTimes(1);
    expect(context.pushSettings).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['calendar', 'menu', 'settings']);
  });

  it('writes the dock badge through the account surface owner', () => {
    const { context, hooks } = makeContext([account(ACCOUNT_A)]);

    publishDockBadge(context, 3);

    expect(hooks.updateDockBadge).toHaveBeenCalledWith(3);
    expect(hooks.updateDockBadge).toHaveBeenCalledTimes(1);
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
    expect(main).toMatch(/publishDockBadge\(accountSurfacesContext\(\), count\)/);
  });
});
