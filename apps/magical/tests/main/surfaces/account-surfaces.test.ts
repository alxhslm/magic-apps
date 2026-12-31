import { clearAccountPartition, type AccountId } from '@magic-apps/core';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { CalendarAccount } from '../../../src/main/owners/accounts/accounts.js';

const focus = vi.hoisted(() => ({
  reload: vi.fn<(liveAccountIds: readonly AccountId[]) => void>(),
}));

vi.mock('@magic-apps/core', async () => {
  const actual = await vi.importActual<typeof import('@magic-apps/core')>('@magic-apps/core');
  return { ...actual, clearAccountPartition: vi.fn() };
});
vi.mock('../../../src/main/owners/focus-filter/focus-filter-manager.js', () => ({
  reloadFocusFilter: (liveAccountIds: readonly AccountId[]) => focus.reload(liveAccountIds),
}));
vi.mock('../../../src/main/owners/settings/settings.js', () => ({
  clearRememberedActiveAccount: vi.fn(),
  forgetAccountSettings: vi.fn(),
  pushAccountsToSettings: vi.fn(),
  pushSettingsToWindow: vi.fn(),
}));
vi.mock('../../../src/main/owners/dock/dock.js', () => ({ updateDockBadge: vi.fn() }));

import { updateDockBadge } from '../../../src/main/owners/dock/dock.js';
import {
  clearRememberedActiveAccount,
  forgetAccountSettings,
  pushAccountsToSettings,
  pushSettingsToWindow,
} from '../../../src/main/owners/settings/settings.js';
import {
  handleAccountStoreChange,
  handleFocusFilterChange,
  publishDockBadge,
  type AccountSurfacesContext,
} from '../../../src/main/surfaces/account-surfaces.js';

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
    accountsNeedingSignIn: vi.fn(() => new Set(['needs-sign-in' as AccountId])),
  };
  const menuBar = { updateAccounts: vi.fn(() => events?.push('menuBar')) };
  const sidebar = { updateAccounts: vi.fn(() => events?.push('sidebar')) };
  const menu = { apply: vi.fn(() => events?.push('menu')) };
  const context: AccountSurfacesContext = {
    store: { list: () => accounts },
    calendar,
    menuBar,
    sidebar,
    menu,
  };
  return { context, calendar, menuBar, sidebar, menu, eventsMap };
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
    const { context, calendar, menuBar, sidebar, eventsMap } = makeContext(remaining, {
      events,
    });

    handleAccountStoreChange({ type: 'removed', account: removed }, context, false);

    expect(focus.reload).toHaveBeenCalledWith([ACCOUNT_A]);
    expect(forgetAccountSettings).toHaveBeenCalledWith(new Set([ACCOUNT_A]));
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
      new Set(['needs-sign-in' as AccountId]),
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
 * `main.ts` cannot be imported here, so the wiring in it is held by reading the source.
 * Who may write the dock badge is enforced by the import boundary in eslint.config.mjs.
 */
describe('single ownership of the dock badge', () => {
  const source = (relPath: string) =>
    readFileSync(path.resolve(__dirname, '../../../src', relPath), 'utf8');

  it('routes the calendar service badge report through the surface publisher', () => {
    expect(source('main.ts')).toMatch(
      /calendarService\.onDockBadgeChanged = handleDockBadgeChanged/,
    );
  });
});
