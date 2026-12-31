import { describe, it, expect, vi } from 'vitest';

vi.mock('@magic-apps/core/logger', async () => {
  const { makeLoggerStub } = await import('../../native-stubs.js');
  return makeLoggerStub({ logger: { warn: vi.fn() } });
});

import {
  shareableEid,
  shareableEventLink,
  shareableWebEventLink,
  eventEid,
} from '../../../src/main/event-links.js';
import { eventIdFromRoute } from '../../../src/lib/calendar-routes.js';
import type { NormalizedCalendarEvent } from '../../../src/main/calendar-decoder.js';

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

describe('shareableEid on a working location', () => {
  it('rebuilds the eid from the composite chip', () => {
    // `_WL_<start>__<end>__<calendar>__<eventId>`, the last two base64url. Google's event route
    // opens the result: checked against a live account, it lands on the location's panel.
    const calendar = Buffer.from('me@work.com', 'utf8').toString('base64url');
    const chip = `_WL_1750000000000__1750003600000__${calendar}__abc123`;

    expect(shareableEid(chip)).toBe(eid('abc123'));
  });

  it('gives nothing for a composite it cannot read', () => {
    expect(shareableEid('_WL_1__2__only-three')).toBe('_WL_1__2__only-three');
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
