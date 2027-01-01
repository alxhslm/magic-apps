import { describe, it, expect } from 'vitest';
import type { AccountId } from '@magic-apps/core';
import {
  resolveActiveRoute,
  weekdayMismatchOthers,
  otherAccountIds,
} from '../../src/lib/date-lock-rules.js';
import type { CalendarRouteInfo } from '../../src/lib/calendar-routes.js';

const A = 'acc_a' as AccountId;
const B = 'acc_b' as AccountId;
const C = 'acc_c' as AccountId;

function urlRoute(timeframe: string, dateStr?: string): CalendarRouteInfo {
  return { timeframe: timeframe as CalendarRouteInfo['timeframe'], dateStr };
}

describe('resolveActiveRoute', () => {
  it('prefers the view URL when it names a date', () => {
    expect(
      resolveActiveRoute(urlRoute('week', '2026-09-24'), {
        timeframe: 'week',
        dateStr: '2026-09-17',
      }),
    ).toEqual({ timeframe: 'week', dateStr: '2026-09-24' });
  });

  it('falls back to the reported route when the URL names no date', () => {
    expect(
      resolveActiveRoute(urlRoute('year'), { timeframe: 'week', dateStr: '2026-09-17' }),
    ).toEqual({
      timeframe: 'week',
      dateStr: '2026-09-17',
    });
  });

  it('returns nothing when neither names a date', () => {
    expect(resolveActiveRoute(null, undefined)).toBeUndefined();
    expect(resolveActiveRoute(urlRoute('tasks'), undefined)).toBeUndefined();
  });
});

describe('weekdayMismatchOthers', () => {
  it('lists loaded accounts whose week starts on a different day', () => {
    expect(
      weekdayMismatchOthers({
        activeFirstWeekday: 2,
        accounts: [
          { accountId: B, accountName: 'Work', firstWeekday: 1 },
          { accountId: A, accountName: 'Home', firstWeekday: 2 },
        ],
      }),
    ).toEqual([{ accountId: B, accountName: 'Work', firstWeekday: 1 }]);
  });

  it('ignores accounts without a reported week start', () => {
    expect(
      weekdayMismatchOthers({
        activeFirstWeekday: 2,
        accounts: [{ accountId: B, accountName: 'Work', firstWeekday: undefined }],
      }),
    ).toEqual([]);
  });

  it('returns nothing when the active account has no week start', () => {
    expect(
      weekdayMismatchOthers({
        activeFirstWeekday: undefined,
        accounts: [{ accountId: B, accountName: 'Work', firstWeekday: 1 }],
      }),
    ).toEqual([]);
  });
});

describe('otherAccountIds', () => {
  it('keeps every pool account but the source, in pool order', () => {
    expect(otherAccountIds([A, B], A)).toEqual([B]);
    expect(otherAccountIds([A, B, C], B)).toEqual([A, C]);
  });
});
