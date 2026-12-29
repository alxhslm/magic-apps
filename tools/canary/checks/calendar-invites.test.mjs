import { URL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { runInvitesCanary } from './calendar-invites.mjs';

/**
 * The decoder and the event-link readers are Magical's builds, which a test run does not have.
 * What these tests exercise is the canary's own side of the contract: a decoder that hands back
 * the events a case names and unwraps Google's redirector the way the app does, and link readers
 * with the same two answers the app reads off an event.
 */
const decoderFor = (events) => ({
  RESPONSE_NEEDS_ACTION: 0,
  RESPONSE_DECLINED: 1,
  RESPONSE_TENTATIVE: 2,
  RESPONSE_ACCEPTED: 3,
  parsePrefetchEventRangeResponse: () => ({ events, calendars: [{}] }),
  unwrapRedirectors: (url) => {
    try {
      const wrapped = new URL(url);
      if (/google\.[a-z.]+$/.test(wrapped.hostname) && wrapped.pathname === '/url') {
        return wrapped.searchParams.get('q') ?? wrapped.searchParams.get('url') ?? url;
      }
    } catch {
      // A URL the app cannot parse is unwrapped to itself.
    }
    return url;
  },
});

const linksFor = ({ eids = {}, malformed = [] } = {}) => ({
  extractEid: (event) => eids[event.id],
  isWellFormedEid: (eid) => !malformed.includes(eid),
});

const event = (overrides = {}) => ({
  id: 'evt-1',
  calendarIds: ['primary'],
  summary: 'Secret Title',
  webUrl: 'https://www.google.com/calendar/event?eid=secret-eid',
  startTime: new Date('2026-01-06T09:00:00Z'),
  endTime: new Date('2026-01-06T10:00:00Z'),
  isAllDay: false,
  attendees: [],
  eventType: 0,
  myResponseStatus: 'notInvited',
  reminders: 'unknown',
  ...overrides,
});

/** An invitation: a guest list with an answer from each side. */
const invitation = (overrides = {}) =>
  event({
    attendees: [
      { email: 'guest@example.com', responseStatus: 2, ownsThisCalendar: false },
      { email: 'test.account@example.com', responseStatus: 3, ownsThisCalendar: true },
    ],
    myResponseStatus: 3,
    ...overrides,
  });

function collector() {
  const lines = [];
  const push = (...args) =>
    lines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  return { lines, log: push, logError: push };
}

async function runOn({ fetchResult, events = [], links = linksFor() } = {}) {
  const output = collector();
  const result = await runInvitesCanary({
    transport: async () => fetchResult ?? { ok: true, status: 200, text: 'PAYLOAD' },
    decoder: decoderFor(events),
    links,
    log: output.log,
    logError: output.logError,
  });
  return { ...result, output: output.lines.join('\n') };
}

describe('running the invitation check', () => {
  it('skips every shape the window did not carry instead of passing them', async () => {
    const result = await runOn({ events: [event()] });

    expect(result.exitCode).toBe(0);
    expect(result.reason).toBe('passed');
    expect(result.checks.map((check) => check.name)).toEqual([
      'Conference Links',
      'Invitations',
      'Event Links',
    ]);
    expect(result.checks.every((check) => check.status === 'skip')).toBe(true);
    expect(result.output).toContain('seed a video meeting to test');
    expect(result.output).toContain('invite the test account to one to test');
    expect(result.output).not.toContain('Secret Title');
  });

  it('passes a conference link once it unwraps to an https address', async () => {
    const result = await runOn({
      events: [
        event({
          conferenceUrl: 'https://www.google.com/url?q=https://meet.google.com/secret-code&usg=x',
        }),
      ],
    });

    expect(result.exitCode).toBe(0);
    const links = result.checks.find((check) => check.name === 'Conference Links');
    expect(links.status).toBe('pass');
    expect(links.detail).toContain('unwrapped 1 conference link(s) to https addresses');
    expect(result.output).not.toContain('secret-code');
  });

  it('fails a conference link that does not unwrap to an https address', async () => {
    const result = await runOn({
      events: [
        event({ conferenceUrl: 'https://www.google.com/url?q=http://meet.example.com/room' }),
        event({ id: 'evt-2', conferenceUrl: 'not a url' }),
      ],
    });

    expect(result.exitCode).toBe(1);
    const links = result.checks.find((check) => check.name === 'Conference Links');
    expect(links.status).toBe('fail');
    expect(links.detail).toContain('not https');
    expect(links.detail).toContain('is not a URL after unwrapping');
  });

  it('passes an invitation whose guests and answers read as the app expects', async () => {
    const result = await runOn({ events: [invitation()] });

    expect(result.exitCode).toBe(0);
    const invitations = result.checks.find((check) => check.name === 'Invitations');
    expect(invitations.status).toBe('pass');
    expect(invitations.detail).toContain('read 2 guest row(s) across 1 invited event(s)');
    expect(invitations.detail).toContain('1 of them answered by the account');
    expect(result.output).not.toContain('guest@example.com');
    expect(result.output).not.toContain('test.account@example.com');
  });

  it('fails an invitation with a guest row or an answer outside what the app reads', async () => {
    const result = await runOn({
      events: [
        invitation({
          attendees: [{ email: 'no-at-sign', responseStatus: 9, ownsThisCalendar: false }],
          myResponseStatus: 7,
        }),
      ],
    });

    expect(result.exitCode).toBe(1);
    const invitations = result.checks.find((check) => check.name === 'Invitations');
    expect(invitations.status).toBe('fail');
    expect(invitations.detail).toContain('carries no address');
    expect(invitations.detail).toContain('no recognised response status');
    expect(invitations.detail).toContain('for the account');
  });

  it('passes events whose eids are well formed and prints none of them', async () => {
    const result = await runOn({
      events: [event()],
      links: linksFor({ eids: { 'evt-1': 'secret-eid-value' } }),
    });

    expect(result.exitCode).toBe(0);
    const resolved = result.checks.find((check) => check.name === 'Event Links');
    expect(resolved.status).toBe('pass');
    expect(resolved.detail).toContain('resolved 1 eid(s)');
    expect(result.output).not.toContain('secret-eid');
  });

  it('fails an eid whose halves are not an event and a calendar', async () => {
    const result = await runOn({
      events: [event()],
      links: linksFor({ eids: { 'evt-1': 'broken-eid' }, malformed: ['broken-eid'] }),
    });

    expect(result.exitCode).toBe(1);
    const resolved = result.checks.find((check) => check.name === 'Event Links');
    expect(resolved.status).toBe('fail');
    expect(resolved.detail).toContain('halves are not an event and a calendar');
  });

  it('reports a decoder that throws as a failed check rather than an empty window', async () => {
    const output = collector();
    const result = await runInvitesCanary({
      transport: async () => ({ ok: true, status: 200, text: 'PAYLOAD' }),
      decoder: {
        ...decoderFor([]),
        parsePrefetchEventRangeResponse: () => {
          throw new Error('Event has no valid id at [0]');
        },
      },
      links: linksFor(),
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
    const result = await runOn({ fetchResult: { ok: false, status: 503, text: '' } });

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
});
