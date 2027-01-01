import type { AccountId } from '@magic-apps/core';
import { describe, it, expect, vi } from 'vitest';

const { warnSpy } = vi.hoisted(() => ({ warnSpy: vi.fn() }));

vi.mock('@magic-apps/core/logger', async () => {
  const { makeLoggerStub } = await import('../native-stubs.js');
  return makeLoggerStub({ logger: { warn: warnSpy } });
});

import {
  accountForEid,
  accountIdFromLink,
  buildEventLink,
  createPopoutDefault,
  decodeEid,
  decodedEventId,
  incomingLink,
  isAllowedCalendarNavigationUrl,
  isIncomingLinkArg,
  isWellFormedEid,
  normalizeFeedUrl,
  parseEventLink,
  parseImportLink,
  parsePopout,
  parseSubscriptionLink,
  eventEid,
  eventForSelectedId,
  extractEid,
  resolveToCalendarUrl,
  resolveToEventEditUrl,
} from '../../src/lib/event-links.js';
import type { NormalizedCalendarEvent } from '../../src/lib/calendar-decoder.js';

const event = (overrides: Partial<NormalizedCalendarEvent> = {}): NormalizedCalendarEvent => ({
  id: 'evt',
  calendarIds: ['me@work.com'],
  summary: 'Standup',
  webUrl: 'https://www.google.com/calendar/event?eid=ABC123xyz',
  created: null,
  updated: null,
  startTime: new Date('2026-09-15T09:00:00Z'),
  endTime: new Date('2026-09-15T09:30:00Z'),
  isAllDay: false,
  myResponseStatus: 3,
  attendees: [],
  eventType: 0,
  reminders: 'unknown',
  ...overrides,
});

describe('extractEid', () => {
  it('reads the eid Google already encoded rather than rebuilding it', () => {
    expect(extractEid(event())).toBe('ABC123xyz');
  });

  it('returns nothing for an event with no usable url', () => {
    expect(extractEid(event({ webUrl: '' }))).toBeUndefined();
    expect(extractEid(event({ webUrl: 'not a url' }))).toBeUndefined();
  });
});

describe('decodeEid', () => {
  it('splits an eid into the event and the calendar it names', () => {
    const eid = Buffer.from('abc123 me@work.com', 'utf8').toString('base64url');

    expect(decodeEid(eid)).toEqual({ eventId: 'abc123', calendarId: 'me@work.com' });
  });

  it('keeps an occurrence stamp with the event id, where the wire puts it', () => {
    const eid = Buffer.from('series_20260915 me@work.com', 'utf8').toString('base64url');

    expect(decodeEid(eid)?.eventId).toBe('series_20260915');
  });

  it('returns nothing for anything that does not decode to the two halves', () => {
    expect(decodeEid(Buffer.from('nospacehere', 'utf8').toString('base64url'))).toBeUndefined();
  });
});

describe('decodedEventId', () => {
  it('names the event inside the eid, and never the calendar beside it', () => {
    const eid = Buffer.from('abc123 me@work.com', 'utf8').toString('base64url');

    expect(decodedEventId(eid)).toBe('abc123');
  });

  it('says unresolved rather than throwing on anything that is not an eid', () => {
    expect(decodedEventId(undefined)).toBe('unresolved');
    expect(decodedEventId('')).toBe('unresolved');
    expect(decodedEventId(Buffer.from('nospacehere', 'utf8').toString('base64url'))).toBe(
      'unresolved',
    );
  });
});

describe('buildEventLink', () => {
  it('builds a precise link when an eid is available', () => {
    const target = parseEventLink(buildEventLink(event(), 'acct' as AccountId));
    expect(target).toEqual({
      accountId: 'acct',
      action: 'reveal',
      eid: 'ABC123xyz',
      // Carried alongside the eid: revealing the event means routing to its day first.
      date: new Date('2026-09-15T09:00:00Z'),
      popout: false,
      popoutRecognised: true,
    });
  });

  it('still resolves a link from before the date was carried', () => {
    expect(parseEventLink('magical://event?account=acct&eid=ABC')).toEqual({
      accountId: 'acct',
      action: 'reveal',
      eid: 'ABC',
      popout: false,
      popoutRecognised: true,
    });
    expect(parseEventLink('magical://event?eid=ABC')).toEqual({
      action: 'reveal',
      eid: 'ABC',
      popout: false,
      popoutRecognised: true,
    });
    expect(parseEventLink('magical://date?at=2026-11-01')).toEqual({
      action: 'reveal',
      date: new Date('2026-11-01T00:00:00.000Z'),
    });
  });

  it('falls back to a date link so a banner never carries a dead link', () => {
    const target = parseEventLink(buildEventLink(event({ webUrl: '' }), 'acct' as AccountId));
    expect(target?.accountId).toBe('acct');
    expect(target?.date?.toISOString()).toBe('2026-09-15T09:00:00.000Z');
  });

  it('survives account ids needing encoding, and a base64url eid', () => {
    // Real eids are base64url: `-` and `_`, padding stripped.
    const link = buildEventLink(
      event({ webUrl: 'https://x/?eid=aG-lsbG8_d29y' }),
      'work acct&1' as AccountId,
    );
    expect(parseEventLink(link)).toEqual({
      accountId: 'work acct&1',
      action: 'reveal',
      eid: 'aG-lsbG8_d29y',
      date: new Date('2026-09-15T09:00:00Z'),
      popout: false,
      popoutRecognised: true,
    });
  });

  it('does not turn a plus in an eid into a space', () => {
    expect(extractEid(event({ webUrl: 'https://x/?eid=a+b' }))).toBe('a+b');
  });
});

/** An eid in the shape the wire uses: base64url of `<eventId> <calendarId>`. */
const eidOf = (eventId: string, calendarId = 'me@work.com'): string =>
  Buffer.from(`${eventId} ${calendarId}`, 'utf8').toString('base64url');

/** The Google Calendar URL an event's own `webUrl` carries an eid in. */
const webUrlWith = (eid: string): string => `https://www.google.com/calendar/event?eid=${eid}`;

describe('buildEventLink for an occurrence expanded from a series', () => {
  it('names the occurrence rather than the url it inherited from the series', () => {
    // 11:30 in London on 30 October is 10:30 UTC. The series' newest materialised
    // instance is three weeks later, so the inherited url names that one.
    const expanded = event({
      id: 'series_R20261030T113000',
      instanceId: 'series_R20261030T113000',
      seriesId: 'series',
      startTime: new Date('2026-10-30T10:30:00Z'),
      endTime: new Date('2026-10-30T11:00:00Z'),
      webUrl: webUrlWith(eidOf('series_20261120T113000Z')),
    });

    const target = parseEventLink(buildEventLink(expanded, 'acct' as AccountId));

    expect(decodeEid(target?.eid ?? '')).toEqual({
      eventId: 'series_20261030T103000Z',
      calendarId: 'me@work.com',
    });
  });

  it('spells an all-day occurrence as its date alone', () => {
    const expanded = event({
      id: 'holidays_R20260918',
      instanceId: 'holidays_R20260918',
      seriesId: 'holidays',
      startTime: new Date('2026-09-18T00:00:00Z'),
      endTime: new Date('2026-09-19T00:00:00Z'),
      isAllDay: true,
      webUrl: webUrlWith(eidOf('holidays_20261225')),
    });

    const target = parseEventLink(buildEventLink(expanded, 'acct' as AccountId));

    expect(decodeEid(target?.eid ?? '')?.eventId).toBe('holidays_20260918');
  });

  it('leaves an occurrence the wire named itself alone', () => {
    // A materialised occurrence carries its own eid; rebuilding it would only risk
    // disagreeing with the one Google encoded.
    const materialised = event({
      id: 'series_20261120T113000Z',
      webUrl: webUrlWith(eidOf('series_20261120T113000Z')),
    });

    expect(parseEventLink(buildEventLink(materialised, 'acct' as AccountId))?.eid).toBe(
      eidOf('series_20261120T113000Z'),
    );
  });

  it('leaves a task chip id as it is', () => {
    // A task's chip id is not an eid and has no calendar half to rebuild around.
    const task = event({
      id: 'series_R20261030T113000',
      instanceId: 'series_R20261030T113000',
      seriesId: 'series',
      webUrl: '',
      chipEid: 'tasks_occurrence-1',
    });

    expect(parseEventLink(buildEventLink(task, 'acct' as AccountId))?.eid).toBe(
      'tasks_occurrence-1',
    );
  });
});

describe('parseEventLink', () => {
  it('rejects links that are not ours or are incomplete', () => {
    expect(parseEventLink('https://example.com')).toBeNull();
    expect(parseEventLink('magical://event')).toBeNull();
    expect(parseEventLink('magical://date')).toBeNull();
    expect(parseEventLink('magical://event?account=a')).toBeNull();
    expect(parseEventLink('magical://unknown?account=a')).toBeNull();
    expect(parseEventLink('magical://date?account=a&at=nonsense')).toBeNull();
    expect(parseEventLink('rubbish')).toBeNull();
  });

  it('exposes the account the link was made in', () => {
    expect(parseEventLink('magical://event?eid=ABC&ctok=YWxleEBleGFtcGxlLmNvbQ')?.ctok).toBe(
      'YWxleEBleGFtcGxlLmNvbQ',
    );
    expect(parseEventLink('magical://event?eid=ABC&ctok=')?.ctok).toBe(undefined);
  });
});

describe('resolveToCalendarUrl', () => {
  it('opens the day even when it knows the event, never the edit form', () => {
    // `/r/eventedit/<eid>` is the only URL that names an event, and it is a form. A
    // link that failed to open the event must not leave the user in an editor.
    expect(
      resolveToCalendarUrl({
        accountId: 'a' as AccountId,
        action: 'reveal',
        eid: 'ABC',
        date: new Date(2026, 8, 15),
      }),
    ).toBe('https://calendar.google.com/calendar/u/0/r/day/2026/9/15');
  });

  it('opens the day when there is no eid', () => {
    expect(
      resolveToCalendarUrl({
        accountId: 'a' as AccountId,
        action: 'reveal',
        date: new Date(2026, 8, 15),
      }),
    ).toBe('https://calendar.google.com/calendar/u/0/r/day/2026/9/15');
  });

  it('respects the account index', () => {
    expect(
      resolveToCalendarUrl(
        { accountId: 'a' as AccountId, action: 'reveal', date: new Date(2026, 8, 15) },
        2,
      ),
    ).toContain('/calendar/u/2/r/');
  });

  it('opens the view the link asked for, not just its first day', () => {
    // A `googlecalendar://r/week/…` link asks for that week. Its mode is the route's own, so
    // the path is the same shape with a different timeframe.
    const date = new Date(2026, 10, 5);
    const at = (view: 'day' | 'week' | 'month') =>
      resolveToCalendarUrl({ accountId: 'a' as AccountId, action: 'reveal', date, view });

    expect(at('day')).toBe('https://calendar.google.com/calendar/u/0/r/day/2026/11/5');
    expect(at('week')).toBe('https://calendar.google.com/calendar/u/0/r/week/2026/11/5');
    expect(at('month')).toBe('https://calendar.google.com/calendar/u/0/r/month/2026/11/5');
  });

  it('stops the path where a view has no day of its own', () => {
    // Year is a year and agenda a month; neither takes a day, so appending one is a route
    // Google does not serve.
    const date = new Date(2026, 10, 5);
    expect(
      resolveToCalendarUrl({ accountId: 'a' as AccountId, action: 'reveal', date, view: 'year' }),
    ).toBe('https://calendar.google.com/calendar/u/0/r/year/2026');
    expect(
      resolveToCalendarUrl({ accountId: 'a' as AccountId, action: 'reveal', date, view: 'agenda' }),
    ).toBe('https://calendar.google.com/calendar/u/0/r/agenda/2026/11');
  });

  it('reads a view off the link, and ignores one it does not serve', () => {
    const parsed = parseEventLink(
      'magical://date?account=a&at=2026-11-05T00%3A00%3A00.000Z&view=week',
    );
    expect(parsed).toMatchObject({ view: 'week' });

    const unknown = parseEventLink(
      'magical://date?account=a&at=2026-11-05T00%3A00%3A00.000Z&view=fortnight',
    );
    expect(unknown).not.toBeNull();
    expect(unknown && 'view' in unknown ? unknown.view : undefined).toBeUndefined();
  });
});

describe('resolveToEventEditUrl', () => {
  it('names the account and the event', () => {
    expect(resolveToEventEditUrl('abc/def', 2)).toBe(
      'https://calendar.google.com/calendar/u/2/r/eventedit/abc%2Fdef',
    );
  });
});

describe('link actions', () => {
  it('reads the action a link asks for', () => {
    const link = 'magical://event?account=acct&eid=ABC&at=2026-09-15T09:00:00Z&action=yes';
    expect(parseEventLink(link)?.action).toBe('yes');
  });

  it('refuses an action it does not know rather than opening the event instead', () => {
    // Doing something other than what a link asked for is worse than doing nothing.
    const link = 'magical://event?account=acct&eid=ABC&action=archive';
    expect(parseEventLink(link)).toBeNull();
  });

  it('refuses to answer or delete a link that names only a day', () => {
    expect(
      parseEventLink('magical://date?account=acct&at=2026-09-15T09:00:00Z&action=no'),
    ).toBeNull();
  });

  it('reads an edit link and the window it asks for', () => {
    const link =
      'magical://event?account=acct&eid=ABC&at=2026-09-15T09:00:00Z&action=edit&popout=1';
    expect(parseEventLink(link)).toMatchObject({ action: 'edit', eid: 'ABC', popout: true });
  });

  it('uses the route default for an unknown popout value and reports it', () => {
    const link = 'magical://event?account=acct&eid=ABC&action=edit&popout=maybe';
    expect(parseEventLink(link)).toMatchObject({
      action: 'edit',
      popout: false,
      popoutRecognised: false,
    });
  });

  it('does not let an edit link name only a day', () => {
    expect(
      parseEventLink('magical://date?account=acct&at=2026-09-15T09:00:00Z&action=edit'),
    ).toBeNull();
  });
});

describe('parsePopout', () => {
  it('reads 1 and 0, and leaves an omitted value to the route', () => {
    expect(parsePopout('1', false)).toEqual({ value: true, recognised: true });
    expect(parsePopout('0', true)).toEqual({ value: false, recognised: true });
    expect(parsePopout(null, true)).toEqual({ value: true, recognised: true });
  });

  it('falls back and reports anything else', () => {
    expect(parsePopout('yes', false)).toEqual({ value: false, recognised: false });
    expect(parsePopout('', true)).toEqual({ value: true, recognised: false });
  });
});

describe('createPopoutDefault', () => {
  it('puts a create link in a window unless it asks for the account view', () => {
    // A link asks for an event to be written rather than for the view to move, which is the
    // same answer Magimail's compose link gives.
    expect(createPopoutDefault(null)).toBe(true);
    expect(createPopoutDefault('1')).toBe(true);
    expect(createPopoutDefault('0')).toBe(false);
  });

  it('keeps the window when the value is not one it knows', () => {
    expect(createPopoutDefault('maybe')).toBe(true);
    expect(createPopoutDefault('')).toBe(true);
  });
});

describe('accountIdFromLink', () => {
  it('reads the account an event, date or search link names', () => {
    expect(accountIdFromLink('magical://event?account=work&eid=ABC&at=2026-09-15')).toBe('work');
    expect(accountIdFromLink('magical://date?account=work&at=2026-09-15')).toBe('work');
    expect(accountIdFromLink('magical://search?q=standup&account=work')).toBe('work');
    expect(
      accountIdFromLink(
        'magical://navigate?url=https%3A%2F%2Fcalendar.google.com%2Fcalendar&account=work',
      ),
    ).toBe('work');
  });

  it('leaves the choice alone for a widget link that names no account', () => {
    expect(accountIdFromLink('magical://create')).toBeUndefined();
    expect(accountIdFromLink('magical://open')).toBeUndefined();
    expect(accountIdFromLink('magical://event?eid=ABC')).toBeUndefined();
  });

  it('is undefined for anything that is not a magical link', () => {
    expect(accountIdFromLink('https://calendar.google.com/?account=work')).toBeUndefined();
    expect(accountIdFromLink('not a url')).toBeUndefined();
    expect(accountIdFromLink('')).toBeUndefined();
  });
});

describe('isAllowedCalendarNavigationUrl', () => {
  it('allows Google Calendar and Tasks hosts and paths', () => {
    expect(
      isAllowedCalendarNavigationUrl('https://calendar.google.com/calendar/u/0/r/settings'),
    ).toBe(true);
    expect(
      isAllowedCalendarNavigationUrl(
        'https://calendar.google.com/calendar/u/0/r?cid=team%40group.calendar.google.com',
      ),
    ).toBe(true);
    expect(isAllowedCalendarNavigationUrl('https://tasks.google.com/embed/')).toBe(true);
    expect(
      isAllowedCalendarNavigationUrl('https://www.google.com/calendar/render?action=TEMPLATE'),
    ).toBe(true);
    expect(isAllowedCalendarNavigationUrl('https://google.com/calendar')).toBe(true);
    expect(isAllowedCalendarNavigationUrl('https://www.google.com/calendar')).toBe(true);
    expect(isAllowedCalendarNavigationUrl('https://google.com/calendar/')).toBe(true);
  });

  it('rejects external and non-calendar URLs, and plaintext http', () => {
    expect(
      isAllowedCalendarNavigationUrl('http://calendar.google.com/calendar/u/0/r/settings'),
    ).toBe(false);
    expect(isAllowedCalendarNavigationUrl('https://mail.google.com/mail/u/0/#inbox')).toBe(false);
    expect(isAllowedCalendarNavigationUrl('https://google.com/search?q=calendar')).toBe(false);
    expect(isAllowedCalendarNavigationUrl('https://evil.com/calendar.google.com')).toBe(false);
    expect(isAllowedCalendarNavigationUrl('javascript:alert(1)')).toBe(false);
    expect(isAllowedCalendarNavigationUrl('not a url')).toBe(false);
  });
});

describe('normalizeFeedUrl', () => {
  it('converts webcal:// to https://', () => {
    expect(normalizeFeedUrl('webcal://example.com/calendar.ics')).toBe(
      'https://example.com/calendar.ics',
    );
  });

  it('converts ical:// to https://', () => {
    expect(normalizeFeedUrl('ical://example.com/calendar.ics')).toBe(
      'https://example.com/calendar.ics',
    );
  });

  it('unwraps nested webcal://https:// URLs', () => {
    expect(normalizeFeedUrl('webcal://https://example.com/calendar.ics')).toBe(
      'https://example.com/calendar.ics',
    );
    expect(normalizeFeedUrl('webcal://http://example.com/calendar.ics')).toBe(
      'http://example.com/calendar.ics',
    );
  });

  it('leaves standard https:// URLs alone', () => {
    expect(normalizeFeedUrl('https://example.com/calendar.ics')).toBe(
      'https://example.com/calendar.ics',
    );
  });
});

describe('parseSubscriptionLink', () => {
  it('parses system webcal:// and ical:// links and preserves third-party query params', () => {
    expect(parseSubscriptionLink('webcal://example.com/fixtures.ics')).toEqual({
      feedUrl: 'https://example.com/fixtures.ics',
    });
    expect(parseSubscriptionLink('ical://example.com/fixtures.ics')).toEqual({
      feedUrl: 'https://example.com/fixtures.ics',
    });
    expect(parseSubscriptionLink('webcal://example.com/fixtures.ics?account=12345')).toEqual({
      feedUrl: 'https://example.com/fixtures.ics?account=12345',
    });
    expect(parseSubscriptionLink('webcal://https://example.com/fixtures.ics')).toEqual({
      feedUrl: 'https://example.com/fixtures.ics',
    });
  });

  it('parses magical://subscribe and magical://webcal deep links', () => {
    expect(
      parseSubscriptionLink(
        'magical://subscribe?url=https%3A%2F%2Fexample.com%2Ffixtures.ics&account=work',
      ),
    ).toEqual({
      feedUrl: 'https://example.com/fixtures.ics',
      accountId: 'work',
    });

    expect(
      parseSubscriptionLink('magical://webcal?url=webcal%3A%2F%2Fexample.com%2Fcal.ics'),
    ).toEqual({
      feedUrl: 'https://example.com/cal.ics',
      accountId: undefined,
    });
  });

  it('rejects non-http(s) feed URLs and incomplete links', () => {
    expect(parseSubscriptionLink('magical://subscribe')).toBeNull();
    expect(parseSubscriptionLink('magical://subscribe?url=javascript%3Aalert(1)')).toBeNull();
    expect(
      parseSubscriptionLink('magical://subscribe?url=file%3A%2F%2F%2Fetc%2Fpasswd'),
    ).toBeNull();
    expect(parseSubscriptionLink('magical://event?eid=123')).toBeNull();
    expect(parseSubscriptionLink('not a url')).toBeNull();
  });
});

describe('parseImportLink', () => {
  it('parses magical://import and magical://ics deep links', () => {
    expect(parseImportLink('magical://import?file=%2Ftmp%2Fevent.ics&account=work')).toEqual({
      filePath: '/tmp/event.ics',
      accountId: 'work',
    });
    expect(parseImportLink('magical://ics?path=%2Ftmp%2Fevent.ics')).toEqual({
      filePath: '/tmp/event.ics',
      accountId: undefined,
    });
  });

  it('returns null when no file or path is provided', () => {
    expect(parseImportLink('magical://import')).toBeNull();
    expect(parseImportLink('magical://date?at=2026-09-15')).toBeNull();
  });
});

describe('isWellFormedEid', () => {
  it('accepts the shape Google emits: an event id and an address', () => {
    const eid = (id: string, cal: string) =>
      Buffer.from(`${id} ${cal}`, 'utf8').toString('base64url');
    expect(isWellFormedEid(eid('abc123', 'me@example.com'))).toBe(true);
    expect(isWellFormedEid(eid('series_20260918T084000Z', 'team@group.calendar.google.com'))).toBe(
      true,
    );
  });

  it('rejects anything that merely decodes to a space', () => {
    // `aGVsbG8gd29ybGQ` is `hello world`: an event id and a calendar id that is not one. Treating
    // this as naming an event is what would let any page raise the failure dialog.
    expect(isWellFormedEid('aGVsbG8gd29ybGQ')).toBe(false);
    expect(isWellFormedEid('UNKNOWN')).toBe(false);
    expect(isWellFormedEid('')).toBe(false);
  });

  it('rejects a decoded id carrying a newline, which would forge a log line', () => {
    const eid = Buffer.from('ev\nil x@y.com', 'utf8').toString('base64url');
    expect(isWellFormedEid(eid)).toBe(false);
  });
});

describe('incomingLink', () => {
  it("reads Google Calendar's own scheme as the route that opens the same thing", () => {
    expect(incomingLink('googlecalendar://event?eid=abc_20260101T090000Z')).toBe(
      'magical://event?eid=abc_20260101T090000Z&action=reveal',
    );
    expect(incomingLink('googlecalendar://r/day/2026/11/5')).toBe(
      'magical://date?at=2026-11-05T00%3A00%3A00.000Z&view=day',
    );
    expect(incomingLink('googlecalendar://r/week/2026/11/5')).toBe(
      'magical://date?at=2026-11-05T00%3A00%3A00.000Z&view=week',
    );
  });

  it('carries the account the link was made in onto the route', () => {
    expect(incomingLink('googlecalendar://event?eid=abc&ctok=YWxleEBleGFtcGxlLmNvbQ')).toBe(
      'magical://event?eid=abc&action=reveal&ctok=YWxleEBleGFtcGxlLmNvbQ',
    );
  });

  it('leaves a link on any other scheme alone', () => {
    expect(incomingLink('magical://event?eid=abc&action=reveal')).toBe(
      'magical://event?eid=abc&action=reveal',
    );
    expect(incomingLink('googlegmail://conversation/?conversationID=thread-f:1')).toBe(
      'googlegmail://conversation/?conversationID=thread-f:1',
    );
  });

  it('logs a Calendar link that names no route we serve, and hands it back unchanged', () => {
    warnSpy.mockClear();
    const unknown = 'googlecalendar://settings?account=alex%40corp.com';
    expect(incomingLink(unknown)).toBe(unknown);
    expect(warnSpy).toHaveBeenCalledOnce();
    expect(warnSpy.mock.calls[0][0]).toContain('googlecalendar');
  });

  it('does not log a magical link it was never asked to translate', () => {
    warnSpy.mockClear();
    incomingLink('magical://open');
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

describe('isIncomingLinkArg', () => {
  it('answers for every scheme the bundle claims', () => {
    expect(isIncomingLinkArg('magical://event?eid=abc')).toBe(true);
    expect(isIncomingLinkArg('googlecalendar://event?eid=abc')).toBe(true);
    expect(isIncomingLinkArg('webcal://example.com/cal.ics')).toBe(true);
    expect(isIncomingLinkArg('ical://example.com/cal.ics')).toBe(true);
  });

  it('leaves another app’s scheme and an ordinary argument alone', () => {
    expect(isIncomingLinkArg('googlegmail://conversation/?conversationID=thread-f:1')).toBe(false);
    expect(isIncomingLinkArg('--inspect=9229')).toBe(false);
  });
});

describe('accountForEid', () => {
  const accounts = [
    {
      id: 'work' as AccountId,
      email: 'alex@example.com',
      calendarIds: ['alex@example.com', 'en.uk#holiday@group.v.calendar.google.com'],
      calendars: [
        { id: 'alex@example.com' },
        { id: 'abc123def456ghi789jkl@group.calendar.google.com' },
        { id: 'feed9876543210abcdefg@import.calendar.google.com' },
      ],
    },
    {
      id: 'personal' as AccountId,
      email: 'example.person@gmail.com',
      calendarIds: ['example.person@gmail.com', 'en.uk#holiday@group.v.calendar.google.com'],
      calendars: [
        { id: 'example.person@gmail.com' },
        { id: 'zzz999yyy888xxx777w@group.calendar.google.com' },
      ],
    },
  ];
  const eidFor = (calendarField: string): string =>
    Buffer.from(`evt123_20261105T090000Z ${calendarField}`, 'utf8').toString('base64url');
  const ctokFor = (address: string): string => Buffer.from(address, 'utf8').toString('base64url');

  it("resolves an event on the account's own calendar", () => {
    // A Gmail primary is compacted to `@m`; a Workspace primary keeps its whole address,
    // because a custom domain has no compact form.
    expect(accountForEid(eidFor('example.person@m'), accounts)?.id).toBe('personal');
    expect(accountForEid(eidFor('alex@example.com'), accounts)?.id).toBe('work');
  });

  it('resolves an event on a secondary calendar the account owns', () => {
    expect(accountForEid(eidFor('abc123def456ghi789jkl@g'), accounts)?.id).toBe('work');
    expect(accountForEid(eidFor('zzz999yyy888xxx777w@g'), accounts)?.id).toBe('personal');
    // An import calendar's domain compacts to `i` like the others.
    expect(accountForEid(eidFor('feed9876543210abcdefg@i'), accounts)?.id).toBe('work');
  });

  it('uses the account on screen when a shared calendar is in more than one', () => {
    // The same calendar in two accounts is one calendar, so either can open the event and
    // the one on screen is the least surprising.
    expect(accountForEid(eidFor('en.uk#holiday@v'), accounts, 'personal' as AccountId)?.id).toBe(
      'personal',
    );
    expect(accountForEid(eidFor('en.uk#holiday@v'), accounts, 'work' as AccountId)?.id).toBe(
      'work',
    );
  });

  it('asks when a shared calendar is in no account that is on screen', () => {
    expect(accountForEid(eidFor('en.uk#holiday@v'), accounts)).toBe(undefined);
    expect(accountForEid(eidFor('en.uk#holiday@v'), accounts, 'third' as AccountId)).toBe(
      undefined,
    );
  });

  it('lets a ctok choose between the accounts that hold the calendar', () => {
    expect(
      accountForEid(
        eidFor('en.uk#holiday@v'),
        accounts,
        'work' as AccountId,
        ctokFor('example.person@gmail.com'),
      )?.id,
    ).toBe('personal');
    expect(
      accountForEid(
        eidFor('en.uk#holiday@v'),
        accounts,
        'personal' as AccountId,
        ctokFor('alex@example.com'),
      )?.id,
    ).toBe('work');
  });

  it('accepts a ctok that still carries its padding', () => {
    const padded = Buffer.from('alex@example.com', 'utf8').toString('base64');
    expect(padded.endsWith('=')).toBe(true);
    expect(
      accountForEid(eidFor('en.uk#holiday@v'), accounts, 'personal' as AccountId, padded)?.id,
    ).toBe('work');
  });

  it('ignores a ctok naming an account that cannot open the event', () => {
    // `ctok` is a query parameter anyone can write, so it chooses between the accounts that
    // hold the calendar and never overrides them.
    expect(
      accountForEid(
        eidFor('abc123def456ghi789jkl@g'),
        accounts,
        undefined,
        ctokFor('example.person@gmail.com'),
      )?.id,
    ).toBe('work');
    // One that names no account at all leaves the shared-calendar rule to answer.
    expect(
      accountForEid(
        eidFor('en.uk#holiday@v'),
        accounts,
        'personal' as AccountId,
        ctokFor('nobody@elsewhere.com'),
      )?.id,
    ).toBe('personal');
    expect(
      accountForEid(eidFor('en.uk#holiday@v'), accounts, 'personal' as AccountId, 'not-a-ctok')?.id,
    ).toBe('personal');
  });

  it('falls back to the local part when the field names no compacted calendar', () => {
    expect(accountForEid(eidFor('example.person@x'), accounts)?.id).toBe('personal');
    expect(accountForEid(eidFor('zzz999yyy888xxx777w@x'), accounts)?.id).toBe('personal');
  });

  it('does not answer on a local part that two accounts share', () => {
    const sameName = [
      { id: 'work' as AccountId, email: 'alex@example.com' },
      { id: 'personal' as AccountId, email: 'alex@personal.example' },
    ];
    expect(accountForEid(eidFor('alex@m'), sameName)).toBe(undefined);
  });

  it('resolves nothing for a calendar no account owns', () => {
    expect(accountForEid(eidFor('colleague@elsewhere.com'), accounts)).toBe(undefined);
    expect(accountForEid(eidFor(''), accounts)).toBe(undefined);
    expect(accountForEid('not-an-eid', accounts)).toBe(undefined);
  });
});

describe('eventForSelectedId', () => {
  it('names the cached event when the page drew its own id', () => {
    const cached = event();
    expect(eventForSelectedId([cached], 'ABC123xyz')).toBe(cached);
  });

  it('names the cached event when the page drew its occurrence eid', () => {
    const occurrence = event({
      id: 'evt_20260915T090000Z',
      webUrl: 'https://www.google.com/calendar/event?eid=series-instance',
      seriesId: 'series',
      instanceId: 'series_20260915T090000Z',
    });
    // A panel is named by the chip the grid drew, which is the occurrence's own id.
    expect(eventForSelectedId([occurrence], eventEid(occurrence) as string)).toBe(occurrence);
  });

  it('gives nothing for an id nothing cached accounts for', () => {
    const cached = event();
    expect(eventForSelectedId([cached], 'ttb_unknown')).toBeUndefined();
    expect(eventForSelectedId([], 'ABC123xyz')).toBeUndefined();
  });
});
