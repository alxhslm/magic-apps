import { describe, it, expect, vi } from 'vitest';

vi.mock('@magic-apps/core/logger', async () => {
  const { makeLoggerStub } = await import('./native-stubs.js');
  return makeLoggerStub({ logger: { warn: vi.fn() } });
});

import {
  isShareableEid,
  shareableEid,
  shareableEventLink,
  shareableWebEventLink,
  eventEid,
} from '../src/event-links.js';
import { eventIdFromRoute } from '../src/calendar-routes.js';
import { EVENT_TYPE, type NormalizedCalendarEvent } from '../src/calendar-decoder.js';

const eid = (eventId: string, calendarId = 'me@work.com'): string =>
  Buffer.from(`${eventId} ${calendarId}`, 'utf8').toString('base64url');

const event = (overrides: Partial<NormalizedCalendarEvent> = {}): NormalizedCalendarEvent => ({
  id: 'evt',
  calendarIds: ['me@work.com'],
  summary: 'Standup',
  webUrl: '',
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

/**
 * An event whose `webUrl` carries an eid.
 *
 * Without one `eventEid` returns nothing, and a test that passes an undefined id never reaches
 * the rules it means to check. The eid is returned beside the event because that is the id a
 * panel would be named by.
 */
const withWebUrl = (
  id: string,
  overrides: Partial<NormalizedCalendarEvent> = {},
): { event: NormalizedCalendarEvent; drawn: string } => {
  const encoded = eid(id);
  return {
    event: event({
      ...overrides,
      webUrl: `https://www.google.com/calendar/event?eid=${encoded}`,
    }),
    drawn: encoded,
  };
};

describe('isShareableEid', () => {
  it('accepts an ordinary event id', () => {
    expect(isShareableEid(eid('abc123'))).toBe(true);
  });

  it('rejects the ids that name something a link cannot open', () => {
    // A task's grid chip, the same task's panel id, and a working location's composite.
    expect(isShareableEid('ttb_abc123')).toBe(false);
    expect(isShareableEid('tasks_abc123')).toBe(false);
    expect(isShareableEid('_WL_1750000000000__1750003600000__bWVAd29yay5jb20__abc123')).toBe(false);
  });

  it('rejects nothing at all', () => {
    expect(isShareableEid(undefined)).toBe(false);
    expect(isShareableEid('')).toBe(false);
  });

  it('answers independently of whether the event is editable', () => {
    // A read-only calendar's event cannot be edited and can still be shared, which is why
    // this is not `isEditableEid`.
    expect(isShareableEid(eid('readonly-event'))).toBe(true);
  });
});

describe('shareableEid', () => {
  it('uses the id the page drew when nothing cached accounts for it', () => {
    const drawn = eid('abc123');
    expect(shareableEid(drawn, [])).toBe(drawn);
  });

  it('resolves through the cached event so an occurrence names its own slot', () => {
    const occurrence = event({
      id: 'evt_20260915T090000Z',
      webUrl: 'https://www.google.com/calendar/event?eid=' + eid('series-instance'),
      seriesId: 'series',
      instanceId: 'series_20260915T090000Z',
    });
    const drawn = eventEid(occurrence);
    expect(drawn).toBeDefined();
    expect(shareableEid(drawn, [occurrence])).toBe(drawn);
  });

  it('gives nothing for a task or a working location chip', () => {
    expect(shareableEid('ttb_abc123')).toBeUndefined();
    expect(shareableEid('_WL_1750000000000__x__y__abc123')).toBeUndefined();
    expect(shareableEid(undefined)).toBeUndefined();
  });

  it('gives nothing for a block that is not an appointment', () => {
    // These carry a plain eid, so the prefix rule does not catch them. Google's event route
    // opens nothing for one, and the wire states the kind on the cached event. The fixture
    // needs a webUrl, or `eventEid` returns nothing and the id rule is what refuses it.
    for (const kind of [
      EVENT_TYPE.OUT_OF_OFFICE,
      EVENT_TYPE.FOCUS_TIME,
      EVENT_TYPE.WORKING_LOCATION,
      EVENT_TYPE.WORKING_LOCATION_ONE_OFF,
      EVENT_TYPE.BIRTHDAY,
    ]) {
      const { event: block, drawn } = withWebUrl('block', { eventType: kind });
      expect(shareableEid(drawn, [block]), `eventType ${kind}`).toBeUndefined();
    }
  });

  it('still shares an appointment, and one created from an email', () => {
    // FROM_GMAIL is an ordinary event with an event page, so it must stay shareable.
    for (const kind of [EVENT_TYPE.DEFAULT, EVENT_TYPE.FROM_GMAIL]) {
      const { event: appointment, drawn } = withWebUrl('appointment', { eventType: kind });
      expect(shareableEid(drawn, [appointment]), `eventType ${kind}`).toBe(drawn);
    }
  });

  it('still shares an id nothing cached accounts for', () => {
    // Outside the polled window there is no kind to read, so this cannot be narrowed further.
    const drawn = eid('abc123');
    expect(shareableEid(drawn, [])).toBe(drawn);
  });
});

describe('shareableEventLink', () => {
  it('hands out the scheme a phone opens, since a share leaves the machine', () => {
    expect(shareableEventLink('abc123')).toBe('googlecalendar://event?eid=abc123');
  });

  it('encodes an eid that carries base64 padding characters', () => {
    expect(shareableEventLink('a+b/c==')).toBe('googlecalendar://event?eid=a%2Bb%2Fc%3D%3D');
  });
});

describe('shareableWebEventLink', () => {
  it('keeps the https address for a recipient with neither app', () => {
    expect(shareableWebEventLink('abc123')).toBe(
      'https://www.google.com/calendar/event?eid=abc123',
    );
    expect(shareableWebEventLink('a+b/c==')).toBe(
      'https://www.google.com/calendar/event?eid=a%2Bb%2Fc%3D%3D',
    );
  });
});

describe('eventIdFromRoute', () => {
  it('reads the event a full-screen editor names', () => {
    expect(eventIdFromRoute('https://calendar.google.com/calendar/u/0/r/eventedit/abc123')).toBe(
      'abc123',
    );
  });

  it('decodes the id Google wrote into the path', () => {
    expect(
      eventIdFromRoute('https://calendar.google.com/calendar/u/0/r/eventedit/a%2Bb%2Fc%3D%3D'),
    ).toBe('a+b/c==');
  });

  it('gives nothing on any other route', () => {
    expect(eventIdFromRoute('https://calendar.google.com/calendar/u/0/r/week/2026/9/15')).toBe(
      undefined,
    );
    expect(eventIdFromRoute(null)).toBeUndefined();
  });
});
