/**
 * The account date lock in isolation.
 *
 * The end-to-end move and leave-alone behaviour through the renderer pool and the
 * background-action host is in `date-lock.test.ts`. Here the controller is driven
 * against a fake port, so the decisions themselves are pinned without a window.
 */
import { describe, it, expect, vi } from 'vitest';
import type { AccountId } from '@magic-apps/core';
import { DateLockController, type DateLockPort } from '../../../src/main/windows/date-lock.js';

const ACTIVE = 'acc_active' as AccountId;
const OTHER = 'acc_other' as AccountId;

/** A port whose answers a test can steer. */
function makePort(overrides: Partial<DateLockPort> = {}) {
  const urls = new Map<string, string>();
  const accounts = new Map<string, string>();
  const storedWeekdays = new Map<AccountId, number>();
  const navigations: { accountId: AccountId; timeframe: string; dateStr: string }[] = [];
  let active = ACTIVE;
  let poolIds: AccountId[] = [ACTIVE, OTHER];
  let loadedIds: AccountId[] = [ACTIVE, OTHER];
  const port: DateLockPort = {
    activeAccountId: () => active,
    viewUrl: (accountId) => urls.get(accountId),
    poolAccountIds: () => poolIds,
    loadedAccountIds: () => loadedIds,
    accountName: (accountId) => accounts.get(accountId) ?? `name:${accountId}`,
    storedFirstWeekday: (accountId) => storedWeekdays.get(accountId),
    navigateAccount: vi.fn((accountId, timeframe, dateStr) => {
      navigations.push({ accountId, timeframe, dateStr });
    }),
    ...overrides,
  };
  const controller = new DateLockController(port);
  return {
    controller,
    port,
    urls,
    accounts,
    storedWeekdays,
    navigations,
    setActive: (id: AccountId | undefined) => {
      active = id as AccountId;
    },
    setPoolIds: (ids: AccountId[]) => {
      poolIds = ids;
    },
    setLoadedIds: (ids: AccountId[]) => {
      loadedIds = ids;
    },
  };
}

describe('DateLockController', () => {
  it('starts with the lock off', () => {
    const { controller } = makePort();
    expect(controller.isKeepingAccountsOnSameDate()).toBe(false);
  });

  it('toggles the lock and reports the new state', () => {
    const { controller } = makePort();
    expect(controller.toggleKeepingAccountsOnSameDate()).toBe(true);
    expect(controller.isKeepingAccountsOnSameDate()).toBe(true);
    expect(controller.toggleKeepingAccountsOnSameDate()).toBe(false);
  });

  it('moves every other pool account when the lock is switched on', () => {
    const { controller, navigations } = makePort();
    controller.reportActiveView(ACTIVE, 'week', '2026-09-17', undefined);
    controller.setKeepingAccountsOnSameDate(true);
    expect(navigations).toEqual([{ accountId: OTHER, timeframe: 'week', dateStr: '2026-09-17' }]);
  });

  it('does not sync a report from a background account', () => {
    const { controller, navigations } = makePort();
    controller.setKeepingAccountsOnSameDate(true);
    controller.reportActiveView(OTHER, 'month', '2026-10-01', undefined);
    expect(navigations).toEqual([]);
  });

  it('moves the other loaded accounts to a report from the active account while locked', () => {
    const { controller, navigations } = makePort();
    controller.setKeepingAccountsOnSameDate(true);
    controller.reportActiveView(ACTIVE, 'week', '2026-09-17', undefined);
    expect(navigations).toEqual([{ accountId: OTHER, timeframe: 'week', dateStr: '2026-09-17' }]);
  });

  it('records the active route without moving anyone on a page-link navigation off lock', () => {
    const { controller, navigations } = makePort();
    controller.recordActiveRoute(ACTIVE, 'week', '2026-09-24');
    expect(controller.currentActiveRoute()).toEqual({ timeframe: 'week', dateStr: '2026-09-24' });
    expect(navigations).toEqual([]);
  });

  it('syncs from an in-page navigation only when locked and on the active account', () => {
    const { controller, navigations } = makePort();
    controller.syncFromActiveNavigation(ACTIVE, 'week', '2026-09-24');
    expect(navigations).toEqual([]);

    controller.setKeepingAccountsOnSameDate(true);
    controller.syncFromActiveNavigation(ACTIVE, 'week', '2026-09-24');
    expect(navigations).toEqual([{ accountId: OTHER, timeframe: 'week', dateStr: '2026-09-24' }]);
  });

  it('prefers the view URL over the last report in the active route', () => {
    const { controller, urls } = makePort();
    controller.reportActiveView(ACTIVE, 'week', '2026-09-17', undefined);
    urls.set(ACTIVE, 'https://calendar.google.com/calendar/u/0/r/week/2026/9/24');
    expect(controller.currentActiveRoute()).toEqual({ timeframe: 'week', dateStr: '2026-09-24' });
  });

  it('falls back to the report when the view URL names no date', () => {
    const { controller, urls } = makePort();
    controller.reportActiveView(ACTIVE, 'week', '2026-09-17', undefined);
    urls.set(ACTIVE, 'https://calendar.google.com/calendar/u/0/r/tasks');
    expect(controller.currentActiveRoute()).toEqual({ timeframe: 'week', dateStr: '2026-09-17' });
  });

  it('steps the other loaded accounts onto the newly selected account while locked', () => {
    const { controller, navigations } = makePort();
    controller.reportActiveView(ACTIVE, 'day', '2026-09-01', undefined);
    controller.setKeepingAccountsOnSameDate(true);
    navigations.length = 0; // the immediate on-switch move is covered above
    controller.syncOtherAccountsToActiveDate(OTHER);
    expect(navigations).toEqual([{ accountId: ACTIVE, timeframe: 'day', dateStr: '2026-09-01' }]);
  });

  it('clears the remembered route', () => {
    const { controller } = makePort();
    controller.reportActiveView(ACTIVE, 'week', '2026-09-17', undefined);
    controller.clearActiveRoute();
    expect(controller.currentActiveRoute()).toBeUndefined();
  });

  it('reports loaded accounts whose week starts on a different day from the active account', () => {
    const { controller, accounts, setLoadedIds } = makePort();
    accounts.set(ACTIVE, 'Personal');
    accounts.set(OTHER, 'Work');
    setLoadedIds([ACTIVE, OTHER]);
    controller.reportActiveView(ACTIVE, 'week', '2026-09-14', 2);
    controller.reportActiveView(OTHER, 'week', '2026-09-13', 1);
    expect(controller.dateLockWeekdayMismatch()).toEqual({
      activeAccountName: 'Personal',
      activeFirstWeekday: 2,
      others: [{ accountName: 'Work', firstWeekday: 1 }],
    });
  });

  it('returns no mismatch when nothing differs', () => {
    const { controller } = makePort();
    controller.reportActiveView(ACTIVE, 'week', '2026-09-14', 2);
    controller.reportActiveView(OTHER, 'week', '2026-09-13', 2);
    expect(controller.dateLockWeekdayMismatch()).toBeUndefined();
  });

  it('forgets a removed account reported as a differing week start', () => {
    const { controller } = makePort();
    controller.reportActiveView(ACTIVE, 'week', '2026-09-14', 2);
    controller.reportActiveView(OTHER, 'week', '2026-09-13', 1);
    expect(controller.dateLockWeekdayMismatch()).toEqual({
      activeAccountName: 'name:acc_active',
      activeFirstWeekday: 2,
      others: [{ accountName: 'name:acc_other', firstWeekday: 1 }],
    });
    controller.forgetAccount(OTHER);
    expect(controller.dateLockWeekdayMismatch()).toBeUndefined();
  });
});
