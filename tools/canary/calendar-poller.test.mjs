import { describe, expect, it } from 'vitest';
import {
  EVENT_RANGE_RPC,
  SECONDARY_CALENDARS_RPC,
  inspectRangeBody,
  runCalendarPollerCanary,
} from './calendar-poller.mjs';
import { DISCOVERY_EXPRESSION } from './calendar-sync.mjs';

/**
 * `CalendarPoller` is Magical's build, which a test run does not have. What these tests exercise is
 * the canary's own side of the contract, so the poller is a stand-in of the same shape that makes
 * the same two requests, and the session is a stand-in for the signed-in page.
 */
const SYNC_ORIGIN = 'https://calendar.google.com';

/** The body the app builds, rebuilt here so a check can read it back. */
function rangeBody({ calendarIds, label = 'calendar.web_20260909.10_p0', flag = 1 }) {
  const payload = [
    [
      calendarIds,
      [null, null, 20458, 20472],
      [null, 3, label, null, null, null, null, 978601681, null, 'WEB', 'prod-00-eu.web', 1],
      [null, 1, 1, 1, 1, null, flag, 0],
    ],
  ];
  return `f.req=${encodeURIComponent(JSON.stringify(payload))}`;
}

const classifyFailure = (err) => {
  if (err?.name === 'CalendarSessionExpiredError') return 'signed-out';
  if (err?.name === 'CalendarRestrictedError') return 'restricted';
  if (err?.name === 'CalendarNetworkError') return 'offline';
  return 'unreadable';
};

const namedError = (name, message = 'stub failure') => Object.assign(new Error(message), { name });

/**
 * A poller of the same shape as Magical's: it asks for the secondary calendar list, then for the
 * range, through the fetch it was handed. `behaviour` can make it fail or ask differently.
 */
function pollerModule({ behaviour } = {}) {
  return {
    classifyFailure,
    CalendarPoller: class {
      constructor(options) {
        this.options = options;
        pollerModule.last = this;
      }

      async events() {
        if (behaviour?.throw) throw behaviour.throw;
        if (behaviour?.skipRequests) return [{ id: 'evt-1' }];

        const secondary = await this.options.fetchImpl(
          `${SYNC_ORIGIN}/calendar/u/${this.options.accountIndex}/${SECONDARY_CALENDARS_RPC}`,
          { method: 'POST', headers: {}, body: 'f.req=%5B%5D' },
        );
        await secondary.text();

        const answer = await this.options.fetchImpl(
          `${SYNC_ORIGIN}/calendar/u/${this.options.accountIndex}/${EVENT_RANGE_RPC}`,
          {
            method: 'POST',
            headers: {},
            body: rangeBody({
              calendarIds: this.options.calendarIds,
              ...behaviour?.body,
            }),
          },
        );
        const text = await answer.text();
        if (!answer.ok)
          throw namedError('CalendarDecodeError', `range returned HTTP ${answer.status}`);
        return [{ id: 'evt-1', summary: 'Secret Title', text }];
      }
    },
  };
}

const decoder = {
  parseSecondaryCalendarIds: (text) => {
    if (text === 'unreadable') throw new Error('secondarycalendars did not parse');
    return ['sub-1@group.calendar.google.com'];
  },
};

/** A session on the signed-in calendar page, answering every call from `answers`. */
function sessionOf({
  discovery = { calendarCount: 2, ids: ['a@b.example', 'c@d.example'], accountIndex: '0' },
  answers = {},
  fetchError = null,
} = {}) {
  return {
    send: async (method, params) => {
      if (params.expression === DISCOVERY_EXPRESSION) {
        if (discovery === null) return { result: { result: { value: undefined } } };
        return { result: { result: { value: discovery } } };
      }
      return { result: {} };
    },
    fetch: async ({ url }) => {
      if (fetchError) return { ok: false, status: 0, transportError: fetchError };
      if (answers[url]) return answers[url];
      return {
        ok: true,
        status: 200,
        text: ")]}'\n\n[]",
        headers: { 'content-type': 'application/json; charset=UTF-8' },
      };
    },
  };
}

function collector() {
  const lines = [];
  const push = (...args) =>
    lines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  return { lines, log: push, logError: push };
}

async function runOn(options = {}) {
  const output = collector();
  const result = await runCalendarPollerCanary({
    session: options.session ?? sessionOf(options),
    poller: options.poller ?? pollerModule(options),
    decoder: options.decoder ?? decoder,
    ...options,
    log: output.log,
    logError: output.logError,
  });
  return { ...result, output: output.lines.join('\n') };
}

describe('reading the body the poller sent', () => {
  it('reads the calendar count, the client label and the occurrence-schedule flag', () => {
    expect(inspectRangeBody(rangeBody({ calendarIds: ['a@b.example', 'c@d.example'] }))).toEqual({
      calendarCount: 2,
      clientLabel: 'calendar.web_20260909.10_p0',
      occurrenceScheduleFlag: 1,
    });
  });

  it('reports nothing for a body that is not the poller’s own request', () => {
    expect(inspectRangeBody('not-a-body')).toBeNull();
    expect(inspectRangeBody('f.req=not-json')).toBeNull();
    expect(inspectRangeBody(undefined)).toBeNull();
  });

  it('reads a label and a flag that have moved as the values they now hold', () => {
    const shape = inspectRangeBody(
      rangeBody({ calendarIds: ['a@b.example'], label: '2027.0.0', flag: 0 }),
    );

    expect(shape).toEqual({
      calendarCount: 1,
      clientLabel: '2027.0.0',
      occurrenceScheduleFlag: 0,
    });
  });
});

describe('running the poller check', () => {
  it('passes a poller whose own request Google still accepts, printing no event content', async () => {
    const result = await runOn();

    expect(result.exitCode).toBe(0);
    expect(result.reason).toBe('passed');
    expect(result.checks.map((check) => check.name)).toEqual([
      'Poller Request Body',
      'Client Label',
      'Occurrence Schedule Flag',
      'Secondary Calendars',
      'Poller Events',
    ]);
    expect(result.checks.every((check) => check.status === 'pass')).toBe(true);
    expect(result.output).toContain('calendar.web_20260909.10_p0');
    expect(result.output).toContain('the poller read 1 event(s) through its own request');
    expect(result.output).not.toContain('Secret Title');
  });

  it('hands the poller a Response carrying the answer, its status and its content type', async () => {
    const result = await runOn({ poller: pollerModule() });
    const answer = await pollerModule.last.options.fetchImpl(
      `${SYNC_ORIGIN}/calendar/u/0/${EVENT_RANGE_RPC}`,
      { method: 'POST', headers: {}, body: rangeBody({ calendarIds: ['a@b.example'] }) },
    );
    const seen = {
      ok: answer.ok,
      status: answer.status,
      type: answer.headers.get('content-type'),
      text: await answer.text(),
    };

    expect(result.exitCode).toBe(0);
    expect(seen).toEqual({
      ok: true,
      status: 200,
      type: 'application/json; charset=UTF-8',
      text: ")]}'\n\n[]",
    });
  });

  it('fails the occurrence-schedule flag when the app asks for a body without one', async () => {
    const result = await runOn({ behaviour: { body: { flag: 0 } } });

    expect(result.exitCode).toBe(1);
    expect(result.reason).toBe('failed');
    const flag = result.checks.find((check) => check.name === 'Occurrence Schedule Flag');
    expect(flag.status).toBe('fail');
    expect(flag.detail).toContain('client flags [6] is 0');
  });

  it('fails when the poller sent no range request at all', async () => {
    const result = await runOn({ behaviour: { skipRequests: true } });

    expect(result.exitCode).toBe(1);
    expect(result.checks.find((check) => check.name === 'Poller Request Body').status).toBe('fail');
    expect(result.checks.find((check) => check.name === 'Client Label').status).toBe('skip');
    expect(result.checks.find((check) => check.name === 'Secondary Calendars').status).toBe('fail');
  });

  it('fails the secondary calendar list when the production reader cannot read it', async () => {
    const result = await runOn({
      session: sessionOf({
        answers: {
          [`${SYNC_ORIGIN}/calendar/u/0/${SECONDARY_CALENDARS_RPC}`]: {
            ok: true,
            status: 200,
            text: 'unreadable',
            headers: {},
          },
        },
      }),
    });

    expect(result.exitCode).toBe(1);
    const secondary = result.checks.find((check) => check.name === 'Secondary Calendars');
    expect(secondary.status).toBe('fail');
    expect(secondary.detail).toContain('did not parse');
  });

  it('asks for the calendars the page names when none were discovered', async () => {
    const result = await runOn({
      discovery: { calendarCount: 0, ids: [], accountIndex: '2' },
    });

    expect(result.exitCode).toBe(0);
    expect(pollerModule.last.options.calendarIds).toEqual(['primary']);
    expect(pollerModule.last.options.accountIndex).toBe('2');
    expect(result.output).toContain('Account index: /u/2');
  });

  it('reads a signed-out session as one, without inventing a verdict on the request', async () => {
    const result = await runOn({
      behaviour: { throw: namedError('CalendarSessionExpiredError', 'Calendar session expired') },
    });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('auth-expired');
    expect(result.checks).toEqual([]);
    expect(result.output).toContain('[AUTH EXPIRED]');
  });

  it('reads an administrator’s block as a run that could not be judged', async () => {
    const result = await runOn({
      behaviour: { throw: namedError('CalendarRestrictedError', 'refused with HTTP 403') },
    });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('restricted');
    expect(result.output).toContain('[RESTRICTED]');
  });

  it('reads a request that never reached Google as a transport failure', async () => {
    const result = await runOn({
      behaviour: { throw: namedError('CalendarNetworkError', 'sync could not reach Google') },
    });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('transport-error');
    expect(result.output).toContain('[TRANSPORT]');
  });

  it('fails an answer Google gave that the poller could not read', async () => {
    const result = await runOn({
      behaviour: { throw: namedError('CalendarDecodeError', 'Event has no valid id at [0]') },
    });

    expect(result.exitCode).toBe(1);
    expect(result.reason).toBe('failed');
    expect(result.checks.find((check) => check.name === 'Poller Events').status).toBe('fail');
    expect(result.output).toContain('CANARY FAILED');
  });

  it('reports the page failing to answer as the reason the driver knows how to fix', async () => {
    const result = await runOn({ session: sessionOf({ fetchError: 'no-calendar-target' }) });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('no-calendar-target');
    expect(result.checks).toEqual([]);
  });

  it('reports a page fetch that got no status as a transport failure', async () => {
    const result = await runOn({
      session: sessionOf({
        answers: {
          [`${SYNC_ORIGIN}/calendar/u/0/${SECONDARY_CALENDARS_RPC}`]: {
            ok: false,
            status: 0,
            error: 'TypeError: Failed to fetch',
          },
        },
      }),
    });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('transport-error');
  });

  it('reports a page that answered discovery with nothing as a CDP failure', async () => {
    const result = await runOn({ discovery: null });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('cdp-socket');
  });
});
