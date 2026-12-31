/**
 * Reading Google Calendar's displayed range.
 *
 * Calendar does not always put its date in the route: a view switch leaves the path at
 * `/r/month` or `/r/week` while the grid stays where the user was. These tests pin down
 * that the rendered `data-datekey` cells decide the range, that the route date wins when
 * it agrees with the grid, and that a day from the leading or trailing week of a month
 * does not drag the anchor into the neighbouring month.
 */
import { describe, it, expect } from 'vitest';
import {
  decodeDateKey,
  dateKeyToISO,
  displayedMonthStart,
  localDayRange,
  readsDrawnRange,
  reportsDrawnRange,
  followsDrawnRange,
  visibleDateRange,
  visibleStartDate,
  visibleWeekStartWeekday,
  resolveAnchorDate,
} from '../../src/lib/calendar-visible-range.js';

/** Packed the way Calendar does: `(year - 1970) << 9 | month << 5 | day`. */
function dateKey(year: number, month: number, day: number): string {
  return String(((year - 1970) << 9) | (month << 5) | day);
}

describe('decodeDateKey', () => {
  it('decodes the packed year, month and day', () => {
    expect(decodeDateKey(dateKey(2026, 11, 1))).toEqual({ year: 2026, month: 11, day: 1 });
    expect(decodeDateKey(dateKey(2026, 12, 31))).toEqual({ year: 2026, month: 12, day: 31 });
    expect(decodeDateKey(dateKey(2018, 10, 31))).toEqual({ year: 2018, month: 10, day: 31 });
  });

  it('rejects values that are not a packed date', () => {
    expect(decodeDateKey(null)).toBeNull();
    expect(decodeDateKey('')).toBeNull();
    expect(decodeDateKey('abc')).toBeNull();
    expect(decodeDateKey('-5')).toBeNull();
    // Month 13 and day 0 are not dates even though the bit fields decode.
    expect(decodeDateKey(String((56 << 9) | (13 << 5) | 1))).toBeNull();
    expect(decodeDateKey(String((56 << 9) | (1 << 5) | 0))).toBeNull();
  });

  it('formats an ISO date', () => {
    expect(dateKeyToISO(dateKey(2026, 11, 5))).toBe('2026-11-05');
  });
});

describe('displayedMonthStart', () => {
  it('picks the month with the most cells, ignoring the neighbouring weeks', () => {
    const keys = [
      // A six-week November 2026: two October days leading, one December day trailing.
      dateKey(2026, 10, 30),
      dateKey(2026, 10, 31),
      ...Array.from({ length: 30 }, (_, i) => dateKey(2026, 11, i + 1)),
      dateKey(2026, 12, 1),
    ];
    expect(displayedMonthStart(keys)).toBe('2026-11-01');
  });

  it('returns null with no dates on screen', () => {
    expect(displayedMonthStart([])).toBeNull();
    expect(displayedMonthStart(['nonsense'])).toBeNull();
  });
});

describe('visibleStartDate', () => {
  it('returns the earliest rendered day', () => {
    expect(
      visibleStartDate([dateKey(2026, 11, 3), dateKey(2026, 11, 1), dateKey(2026, 11, 2)]),
    ).toBe('2026-11-01');
  });
});

describe('visibleDateRange', () => {
  it('spans both ends of a month grid, lead and trailing padding included', () => {
    // A six-week November 2026, which draws two October days and one December day.
    const keys = [
      dateKey(2026, 10, 30),
      dateKey(2026, 10, 31),
      ...Array.from({ length: 30 }, (_, i) => dateKey(2026, 11, i + 1)),
      dateKey(2026, 12, 1),
    ];
    expect(visibleDateRange(keys)).toEqual({ start: '2026-10-30', end: '2026-12-01' });
  });

  it('is the days a week or day grid drew, not the week or day it is named for', () => {
    const week = [2, 3, 4, 5, 6, 7, 8].map((day) => dateKey(2026, 11, day));
    expect(visibleDateRange(week)).toEqual({ start: '2026-11-02', end: '2026-11-08' });

    // A Day grid drawing one cell spans one day.
    expect(visibleDateRange([dateKey(2026, 11, 4)])).toEqual({
      start: '2026-11-04',
      end: '2026-11-04',
    });
  });

  it('spans a year grid, which is why the caller decides whether to read one', () => {
    const keys = [dateKey(2026, 1, 1), dateKey(2026, 6, 15), dateKey(2026, 12, 31)];
    expect(visibleDateRange(keys)).toEqual({ start: '2026-01-01', end: '2026-12-31' });
  });

  it('says nothing with no readable cells, so no range is asked for', () => {
    expect(visibleDateRange([])).toBeNull();
    expect(visibleDateRange(['nonsense', null, undefined])).toBeNull();
  });

  it('finds both ends across a year boundary, where ISO strings order correctly', () => {
    const keys = [dateKey(2026, 12, 28), dateKey(2027, 1, 3)];
    expect(visibleDateRange(keys)).toEqual({ start: '2026-12-28', end: '2027-01-03' });
  });
});

describe('localDayRange', () => {
  it('runs from local midnight to the last millisecond of the end day', () => {
    const range = localDayRange('2030-03-30', '2030-05-10');
    expect(range?.start.getTime()).toBe(new Date('2030-03-30T00:00:00').getTime());
    // Ending at the end day's first millisecond would be recorded as a partial read and asked
    // for again, so the whole day has to be covered.
    expect(range?.end.getTime()).toBe(new Date('2030-05-11T00:00:00').getTime() - 1);
  });

  it('spans a single day when the view draws one', () => {
    const range = localDayRange('2026-11-04', '2026-11-04');
    expect(range?.end.getTime()).toBe(new Date('2026-11-05T00:00:00').getTime() - 1);
  });

  it('crosses a DST boundary without losing or gaining a day', () => {
    // Europe/London springs forward on 29 March 2026, so a week either side is 167 hours.
    const range = localDayRange('2026-03-27', '2026-04-02');
    expect(range?.start.getDate()).toBe(27);
    expect(range?.end.getDate()).toBe(2);
    expect(range?.end.getMonth()).toBe(3);
  });

  it('refuses a date it cannot parse, rather than reading 1970', () => {
    expect(localDayRange('not-a-date', '2030-03-31')).toBeNull();
    expect(localDayRange('2030-03-01', '')).toBeNull();
  });
});

describe('readsDrawnRange', () => {
  it('reads the views whose grid is a span of days you can see an event in', () => {
    for (const timeframe of ['day', 'week', 'month', 'customday', 'customweek']) {
      expect(readsDrawnRange(timeframe)).toBe(true);
    }
  });

  it('leaves Year alone, because one glance would read a whole year', () => {
    // 365 date cells at about 44 KiB a day is roughly 16 MiB an account, for a view nobody
    // reads event details from.
    expect(readsDrawnRange('year')).toBe(false);
  });

  it('leaves Schedule alone, because its continuous scroll is the sidebar’s behaviour', () => {
    expect(readsDrawnRange('schedule')).toBe(false);
  });

  it('says nothing about a view it has not been taught, so an unknown mode reads nothing', () => {
    expect(readsDrawnRange('agenda')).toBe(false);
    expect(readsDrawnRange(null)).toBe(false);
    expect(readsDrawnRange(undefined)).toBe(false);
  });
});

describe('visibleWeekStartWeekday', () => {
  it('reads the week start from the leftmost cell of a Sunday-first week', () => {
    // 1-7 November 2026, Sunday to Saturday.
    const keys = [1, 2, 3, 4, 5, 6, 7].map((day) => dateKey(2026, 11, day));
    expect(visibleWeekStartWeekday('week', keys)).toBe(1);
  });

  it('reads the week start from the leftmost cell of a Monday-first week', () => {
    // 2-8 November 2026, Monday to Sunday.
    const keys = [2, 3, 4, 5, 6, 7, 8].map((day) => dateKey(2026, 11, day));
    expect(visibleWeekStartWeekday('week', keys)).toBe(2);
  });

  it('takes a month grid’s lead padding for the week start', () => {
    // November 2026 begins on a Sunday: a Monday-first grid opens on 26 October.
    const month = [26, 27, 28, 29, 30, 31].map((day) => dateKey(2026, 10, day));
    month.push(dateKey(2026, 11, 1));
    expect(visibleWeekStartWeekday('month', month)).toBe(2);

    // The same month on a Sunday-first grid needs no lead padding, so the 1st leads.
    expect(visibleWeekStartWeekday('month', [dateKey(2026, 11, 1), dateKey(2026, 11, 2)])).toBe(1);
  });

  it('says nothing for a view whose grid is not laid out in weeks', () => {
    // A Day grid's only cell is the day itself, and a Year grid is months, so neither
    // cell is the first day of a week and the caller keeps the weekday it already has.
    expect(visibleWeekStartWeekday('day', [dateKey(2026, 11, 4)])).toBeNull();
    expect(visibleWeekStartWeekday('schedule', [dateKey(2026, 11, 4)])).toBeNull();
    expect(visibleWeekStartWeekday('year', [dateKey(2026, 1, 1)])).toBeNull();
  });

  it('says nothing with no cells on screen', () => {
    expect(visibleWeekStartWeekday('week', [])).toBeNull();
  });
});

describe('resolveAnchorDate', () => {
  const novemberGrid = [
    dateKey(2026, 10, 30),
    dateKey(2026, 10, 31),
    ...Array.from({ length: 30 }, (_, i) => dateKey(2026, 11, i + 1)),
    dateKey(2026, 12, 1),
  ];

  it('follows the rendered month when the route carries no date', () => {
    expect(
      resolveAnchorDate({
        timeframe: 'month',
        routeDateStr: null,
        dateKeys: novemberGrid,
        todayISO: '2027-02-14',
      }),
    ).toBe('2026-11-01');
  });

  it('follows the rendered month when the route date is stale', () => {
    expect(
      resolveAnchorDate({
        timeframe: 'month',
        routeDateStr: '2027-02-14',
        dateKeys: novemberGrid,
        todayISO: '2027-02-14',
      }),
    ).toBe('2026-11-01');
  });

  it('keeps the selected day when the route date is in the rendered month', () => {
    expect(
      resolveAnchorDate({
        timeframe: 'month',
        routeDateStr: '2026-11-21',
        dateKeys: novemberGrid,
        todayISO: '2027-02-14',
      }),
    ).toBe('2026-11-21');
  });

  it('keeps the route date when it falls among the drawn days', () => {
    expect(
      resolveAnchorDate({
        timeframe: 'week',
        routeDateStr: '2026-11-21',
        dateKeys: novemberGrid,
        todayISO: '2027-02-14',
      }),
    ).toBe('2026-11-21');

    expect(
      resolveAnchorDate({
        timeframe: 'day',
        routeDateStr: '2026-11-04',
        dateKeys: [dateKey(2026, 11, 4)],
        todayISO: '2027-02-14',
      }),
    ).toBe('2026-11-04');
  });

  it('follows the drawn week when the route date is stale', () => {
    expect(
      resolveAnchorDate({
        timeframe: 'week',
        routeDateStr: '2026-12-07',
        dateKeys: novemberGrid,
        todayISO: '2027-02-14',
      }),
    ).toBe('2026-10-30');

    expect(
      resolveAnchorDate({
        timeframe: 'day',
        routeDateStr: '2026-12-07',
        dateKeys: [dateKey(2026, 11, 4)],
        todayISO: '2027-02-14',
      }),
    ).toBe('2026-11-04');
  });

  it('falls back to the first rendered day, then today, when the route has none', () => {
    expect(
      resolveAnchorDate({
        timeframe: 'week',
        routeDateStr: null,
        dateKeys: [dateKey(2026, 12, 7), dateKey(2026, 12, 8)],
        todayISO: '2027-02-14',
      }),
    ).toBe('2026-12-07');

    expect(
      resolveAnchorDate({
        timeframe: 'schedule',
        routeDateStr: null,
        dateKeys: [],
        todayISO: '2027-02-14',
      }),
    ).toBe('2027-02-14');
  });
});

describe('reportsDrawnRange', () => {
  it('reports the views that are read, and Schedule which is only followed', () => {
    for (const timeframe of ['day', 'week', 'month', 'customday', 'customweek']) {
      expect(reportsDrawnRange(timeframe)).toBe(true);
    }
    expect(reportsDrawnRange('schedule')).toBe(true);
    // Google's own route for the view the app calls Schedule. Losing this name is what silently
    // dropped the range, so it is asserted rather than implied by the other two.
    expect(reportsDrawnRange('agenda')).toBe(true);
  });

  it('reports nothing for Year, which reads and follows nothing', () => {
    expect(reportsDrawnRange('year')).toBe(false);
    expect(reportsDrawnRange(null)).toBe(false);
    expect(reportsDrawnRange(undefined)).toBe(false);
  });
});

describe('followsDrawnRange', () => {
  it('follows Schedule under both of its names, and nothing else', () => {
    expect(followsDrawnRange('schedule')).toBe(true);
    expect(followsDrawnRange('agenda')).toBe(true);
  });

  it('does not follow a view that draws a day, a week or a month', () => {
    // Those set the sidebar's window from the anchor. Following them would shrink it to a single
    // day in Day view, which emptied the agenda while the cache held the events.
    for (const timeframe of ['day', 'week', 'month', 'customday', 'customweek', 'year']) {
      expect(followsDrawnRange(timeframe)).toBe(false);
    }
    expect(followsDrawnRange(null)).toBe(false);
  });
});
