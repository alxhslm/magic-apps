import { describe, expect, it } from 'vitest';
import { excludedInstants, runRecurrenceCanary } from './calendar-recurrence.mjs';

/**
 * The decoder and the expander are Magical's builds, which a test run does not have. What these
 * tests exercise is the canary's own side of the contract: a decoder that hands back the events a
 * case names, and an expander that answers with the expansion that case describes.
 */
/** A wall-clock instant a given number of days from today, so the fixtures sit in the live window. */
const day = (offset, hour = 9) => {
  const now = new Date();
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + offset, hour),
  );
};

/** The EXDATE spelling of an instant, as the wire writes it. */
const exdateOf = (instant) => `EXDATE:${instant.toISOString().replace(/[-:]|\.\d+Z$/g, '')}Z`;

const decoderFor = (events) => ({
  parsePrefetchEventRangeResponse: () => ({ events, calendars: [{}] }),
});

const expanderFor = (expand) => ({ expandRecurringEvents: expand });

/** A standalone event: no series, no occurrence stamp, so the expander passes it through. */
const standalone = (overrides = {}) => ({
  id: 'evt-1',
  calendarIds: ['primary'],
  summary: 'Secret Title',
  startTime: day(1),
  endTime: day(1, 10),
  isAllDay: false,
  attendees: [],
  eventType: 0,
  myResponseStatus: 'notInvited',
  reminders: 'unknown',
  ...overrides,
});

/** A weekly series: the master, one materialised occurrence and the schedule Google lists. */
const series = (overrides = {}) => ({
  id: 'series-1',
  calendarIds: ['primary'],
  summary: 'Secret Series',
  startTime: day(1),
  endTime: day(1, 10),
  isAllDay: false,
  attendees: [],
  eventType: 0,
  myResponseStatus: 'notInvited',
  reminders: 'unknown',
  recurrenceRule: 'RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=3',
  occurrenceStarts: [day(1), day(8)],
  ...overrides,
});

const materialised = (start, overrides = {}) => ({
  id: `series-1_${start.toISOString().replace(/[-:]|\.\d+/g, '')}`,
  seriesId: 'series-1',
  calendarIds: ['primary'],
  summary: 'Secret Series',
  startTime: start,
  endTime: new Date(start.getTime() + 3600_000),
  isAllDay: false,
  attendees: [],
  eventType: 0,
  myResponseStatus: 'notInvited',
  reminders: 'unknown',
  ...overrides,
});

/** What Magical's expander answers for the series above: its materialised and listed occurrences. */
const expandSeries = (events) =>
  events
    .filter((event) => !event.isCancelled && !event.recurrenceRule)
    .map((event) => ({ ...event, seriesId: event.seriesId }));

function collector() {
  const lines = [];
  const push = (...args) =>
    lines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  return { lines, log: push, logError: push };
}

async function runOn({ fetchResult, events = [], expand = expandSeries } = {}) {
  const output = collector();
  const result = await runRecurrenceCanary({
    transport: async () => fetchResult ?? { ok: true, status: 200, text: 'PAYLOAD' },
    decoder: decoderFor(events),
    recurrence: expanderFor(expand),
    log: output.log,
    logError: output.logError,
  });
  return { ...result, output: output.lines.join('\n') };
}

describe('reading the exclusions a series carries', () => {
  it('reads the UTC slots an EXDATE rule excludes', () => {
    const instants = excludedInstants(['EXDATE:20260113T090000Z']);

    expect(instants).toEqual([new Date('2026-01-13T09:00:00Z')]);
  });

  it('reads a rule naming more than one slot', () => {
    const instants = excludedInstants(['EXDATE:20260113T090000Z,20260120T090000Z']);

    expect(instants).toHaveLength(2);
  });

  it('leaves a zoned or floating time to the series’ own rule', () => {
    expect(
      excludedInstants(['EXDATE;TZID=Europe/London:20260113T090000', 'EXDATE:20260113']),
    ).toEqual([]);
  });

  it('reads nothing out of a rule that is not an EXDATE at all', () => {
    expect(excludedInstants([])).toEqual([]);
    expect(excludedInstants([undefined, '', 'RRULE:FREQ=WEEKLY'])).toEqual([]);
  });
});

describe('running the recurrence check', () => {
  it('passes a window with no recurring series, skipping the series checks explicitly', async () => {
    const result = await runOn({ events: [standalone()] });

    expect(result.exitCode).toBe(0);
    expect(result.reason).toBe('passed');
    expect(result.checks.map((check) => check.name)).toEqual([
      'Recurring Series',
      'Expander',
      'Expanded Shape',
      'Single Events Preserved',
      'Listed Slots',
      'Exclusions',
    ]);
    const skipped = result.checks.filter((check) => check.status === 'skip').map((c) => c.name);
    expect(skipped).toEqual(['Recurring Series', 'Listed Slots', 'Exclusions']);
    expect(result.output).toContain('seed a series to exercise the expander');
    expect(result.output).toContain(
      'followed 1 standalone event(s) through the expander unchanged',
    );
    expect(result.output).not.toContain('Secret Title');
  });

  it('passes a series the expander turns into its listed and materialised occurrences', async () => {
    const events = [series(), materialised(day(1))];
    const result = await runOn({ events });

    expect(result.exitCode).toBe(0);
    expect(result.checks.find((check) => check.name === 'Recurring Series').status).toBe('pass');
    expect(result.checks.find((check) => check.name === 'Expander').detail).toContain(
      'expanded 1 event(s) from 2 decoded event(s)',
    );
    expect(result.checks.find((check) => check.name === 'Listed Slots').status).toBe('pass');
  });

  it('fails when the expander throws rather than reporting an expansion', async () => {
    const result = await runOn({
      events: [series()],
      expand: () => {
        throw new Error('boom');
      },
    });

    expect(result.exitCode).toBe(1);
    expect(result.reason).toBe('failed');
    const expander = result.checks.find((check) => check.name === 'Expander');
    expect(expander.status).toBe('fail');
    expect(expander.detail).toContain('expandRecurringEvents threw: boom');
    expect(result.checks.find((check) => check.name === 'Expanded Shape').status).toBe('skip');
  });

  it('fails an expanded event whose shape is not a whole event', async () => {
    const result = await runOn({
      events: [standalone()],
      expand: () => [
        { id: 'evt-1', startTime: day(1, 10), endTime: day(1) },
        { id: '', startTime: day(1), endTime: day(1, 10) },
        {
          id: 'evt-3',
          startTime: day(60),
          endTime: day(60, 10),
        },
      ],
    });

    expect(result.exitCode).toBe(1);
    const shape = result.checks.find((check) => check.name === 'Expanded Shape');
    expect(shape.status).toBe('fail');
    expect(shape.detail).toContain('ends before it starts');
    expect(shape.detail).toContain('carries no id');
    expect(shape.detail).toContain('falls outside the window');
  });

  it('fails a standalone event the expander dropped on its way through', async () => {
    const result = await runOn({ events: [standalone()], expand: () => [] });

    expect(result.exitCode).toBe(1);
    const preserved = result.checks.find((check) => check.name === 'Single Events Preserved');
    expect(preserved.status).toBe('fail');
    expect(preserved.detail).toContain('1 standalone event(s) did not come through');
  });

  it('fails an occurrence emitted at a slot the series’ schedule never listed', async () => {
    const events = [series()];
    const result = await runOn({
      events,
      expand: () => [
        {
          ...materialised(day(2)),
          id: 'series-1_R20260107T090000',
          instanceId: 'series-1_R20260107T090000',
        },
      ],
    });

    expect(result.exitCode).toBe(1);
    const listed = result.checks.find((check) => check.name === 'Listed Slots');
    expect(listed.status).toBe('fail');
    expect(listed.detail).toContain("sit at a slot the series' schedule does not list");
  });

  it('passes an occurrence the expander emitted from the listed schedule', async () => {
    const events = [series()];
    const result = await runOn({
      events,
      expand: () => [
        {
          ...materialised(day(8)),
          id: 'series-1_R20260113T090000',
          instanceId: 'series-1_R20260113T090000',
        },
      ],
    });

    expect(result.exitCode).toBe(0);
    expect(result.checks.find((check) => check.name === 'Listed Slots').status).toBe('pass');
  });

  it('fails an occurrence the series excludes with an EXDATE rule', async () => {
    const events = [
      series({
        recurrenceExceptions: [exdateOf(day(8))],
        occurrenceStarts: [day(1)],
      }),
    ];
    const result = await runOn({
      events,
      expand: () => [
        {
          ...materialised(day(8)),
          id: 'series-1_R20260113T090000',
        },
      ],
    });

    expect(result.exitCode).toBe(1);
    const exclusions = result.checks.find((check) => check.name === 'Exclusions');
    expect(exclusions.status).toBe('fail');
    expect(exclusions.detail).toContain('excluded occurrence(s) were emitted anyway');
  });

  it('passes a series whose excluded occurrence stayed out of the expanded set', async () => {
    const events = [
      series({
        recurrenceExceptions: [exdateOf(day(8))],
        occurrenceStarts: [day(1)],
      }),
    ];
    const result = await runOn({
      events,
      expand: () => [materialised(day(1))],
    });

    expect(result.exitCode).toBe(0);
    const exclusions = result.checks.find((check) => check.name === 'Exclusions');
    expect(exclusions.status).toBe('pass');
    expect(exclusions.detail).toContain('1 excluded occurrence(s) across 1 series');
  });

  it('skips the exclusions when the EXDATE rules name no slot it can compare', async () => {
    const events = [
      series({ recurrenceExceptions: ['EXDATE;TZID=Europe/London:20260113T090000'] }),
    ];
    const result = await runOn({ events, expand: () => [] });

    expect(result.exitCode).toBe(0);
    const exclusions = result.checks.find((check) => check.name === 'Exclusions');
    expect(exclusions.status).toBe('skip');
    expect(exclusions.detail).toContain('no UTC slot this check can compare');
  });

  it('reports a decoder that throws as a failed check rather than an empty window', async () => {
    const output = collector();
    const result = await runRecurrenceCanary({
      transport: async () => ({ ok: true, status: 200, text: 'PAYLOAD' }),
      decoder: {
        parsePrefetchEventRangeResponse: () => {
          throw new Error('Event has no valid id at [0]');
        },
      },
      recurrence: expanderFor(expandSeries),
      log: output.log,
      logError: output.logError,
    });

    expect(result.exitCode).toBe(1);
    expect(result.reason).toBe('failed');
    expect(result.checks).toEqual([
      { name: 'Decoded Feed', status: 'fail', detail: expect.stringContaining('no valid id') },
    ]);
  });

  it('reads a 401 as an expired session rather than a broken feed', async () => {
    const result = await runOn({ fetchResult: { ok: false, status: 401, text: '' } });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('auth-expired');
    expect(result.checks).toEqual([]);
  });

  it('reports another non-OK status as an HTTP error', async () => {
    const result = await runOn({ fetchResult: { ok: false, status: 500, text: '' } });

    expect(result.exitCode).toBe(1);
    expect(result.reason).toBe('http-error');
  });

  it('keeps a transport error reason and judges nothing', async () => {
    const result = await runOn({
      fetchResult: { ok: false, status: 0, transportError: 'no-calendar-target' },
    });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('no-calendar-target');
    expect(result.checks).toEqual([]);
  });

  it('asks the transport for the range the driver set', async () => {
    const asked = [];
    const output = collector();

    await runRecurrenceCanary({
      transport: async (request) => {
        asked.push(request.rangeDays);
        return { ok: true, status: 200, text: 'PAYLOAD' };
      },
      decoder: decoderFor([]),
      recurrence: expanderFor(expandSeries),
      rangeDays: 30,
      log: output.log,
      logError: output.logError,
    });

    expect(asked).toEqual([30]);
  });
});
