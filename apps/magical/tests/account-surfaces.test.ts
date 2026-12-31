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
vi.mock('../src/account-settings.js', () => ({
  forgetAccountSettings: vi.fn(),
  clearRememberedActiveAccount: vi.fn(),
}));
vi.mock('../src/account-partition.js', () => ({ clearAccountPartition: vi.fn() }));
vi.mock('../src/settings.js', () => ({
  pushAccountsToSettings: vi.fn(),
  pushSettingsToWindow: vi.fn(),
}));
vi.mock('../src/dock.js', () => ({ updateDockBadge: vi.fn() }));

import { clearAccountPartition } from '../src/account-partition.js';
import { clearRememberedActiveAccount, forgetAccountSettings } from '../src/account-settings.js';
import { updateDockBadge } from '../src/dock.js';
import { pushAccountsToSettings, pushSettingsToWindow } from '../src/settings.js';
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

function makeContext(accounts: CalendarAccount[], { events }: { events?: string[] } = {}) {
  const eventsMap = new Map();
  const calendar = {
    forgetAccount: vi.fn(() => events?.push('forgetCalendar')),
    syncPollers: vi.fn(() => events?.push('pollers')),
    applyFocusFilter: vi.fn(() => events?.push('calendar')),
    getEvents: vi.fn(() => eventsMap),
  };
  const menuBar = { updateAccounts: vi.fn(() => events?.push('menuBar')) };
  const sidebar = { updateAccounts: vi.fn(() => events?.push('sidebar')) };
  const health = {
    forgetAccounts: vi.fn(() => events?.push('forgetHealth')),
    needsSignIn: vi.fn(() => new Set(['needs-sign-in'])),
  };
  const menu = { apply: vi.fn(() => events?.push('menu')) };
  const context: AccountSurfacesContext = {
    store: { list: () => accounts },
    calendar,
    menuBar,
    sidebar,
    health,
    menu,
  };
  return { context, calendar, menuBar, sidebar, health, menu, eventsMap };
}

beforeEach(() => {
  vi.clearAllMocks();
  focus.reload.mockReset();
});

describe('account surfaces in Magical', () => {
  it('prunes the Focus before redrawing surfaces after a removal with no window', () => {
    const remaining = [account(ACCOUNT_A)];
    const removed = account(ACCOUNT_B);
    const events: string[] = [];
    focus.reload.mockImplementation(() => events.push('reload'));
    vi.mocked(forgetAccountSettings).mockImplementation(() => events.push('forgetSettings'));
    vi.mocked(clearAccountPartition).mockImplementation(() => events.push('clear'));
    vi.mocked(clearRememberedActiveAccount).mockImplementation(() => events.push('clearActive'));
    const { context, calendar, menuBar, sidebar, health, eventsMap } = makeContext(remaining, {
      events,
    });

    handleAccountStoreChange({ type: 'removed', account: removed }, context, false);

    expect(focus.reload).toHaveBeenCalledWith([ACCOUNT_A]);
    expect(forgetAccountSettings).toHaveBeenCalledWith(new Set([ACCOUNT_A]));
    expect(health.forgetAccounts).toHaveBeenCalledWith(new Set([ACCOUNT_A]));
    expect(calendar.forgetAccount).toHaveBeenCalledWith(ACCOUNT_B);
    expect(clearAccountPartition).toHaveBeenCalledWith(removed);
    expect(clearRememberedActiveAccount).toHaveBeenCalledWith(ACCOUNT_B);
    expect(events).toContain('reload');
    for (const redraw of ['menuBar', 'sidebar', 'pollers', 'menu']) {
      expect(events).toContain(redraw);
      expect(events.indexOf('reload')).toBeLessThan(events.indexOf(redraw));
    }
    expect(menuBar.updateAccounts).toHaveBeenCalledWith(remaining);
    expect(sidebar.updateAccounts).toHaveBeenCalledWith(remaining);
    expect(pushAccountsToSettings).toHaveBeenCalledWith(
      remaining,
      eventsMap,
      new Set(['needs-sign-in']),
    );
  });

  it('leaves the remembered account alone when an open window owns the switch', () => {
    const remaining = [account(ACCOUNT_A)];
    const removed = account(ACCOUNT_B);
    const { context } = makeContext(remaining);

    handleAccountStoreChange({ type: 'removed', account: removed }, context, true);

    expect(clearRememberedActiveAccount).not.toHaveBeenCalled();
    expect(clearAccountPartition).toHaveBeenCalledWith(removed);
  });

  it('applies a Focus change through the calendar service and redraws menu and settings', () => {
    const events: string[] = [];
    vi.mocked(pushSettingsToWindow).mockImplementation(() => events.push('pushSettings'));
    const { context, calendar, menu } = makeContext([account(ACCOUNT_A)], { events });

    handleFocusFilterChange(context);

    expect(calendar.applyFocusFilter).toHaveBeenCalledTimes(1);
    expect(menu.apply).toHaveBeenCalledTimes(1);
    expect(pushSettingsToWindow).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['calendar', 'menu', 'pushSettings']);
  });

  it('writes the dock badge through the dock owner', () => {
    publishDockBadge(3);

    expect(updateDockBadge).toHaveBeenCalledWith(3);
    expect(updateDockBadge).toHaveBeenCalledTimes(1);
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
