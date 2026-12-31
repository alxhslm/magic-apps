import type { AccountId } from '@magic-apps/core';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  buildAlertContent,
  dispatchAlert,
  dispatchInvite,
  dispatchNotice,
  formatLead,
  formatSyncAge,
  setAlertActionHandler,
} from '../../../src/main/surfaces/notification-manager.js';
import { postNotification } from '@magic-apps/core/notifications';
import { isCalendarSilencedByFocus } from '../../../src/main/owners/focus-filter/focus-filter-manager.js';
import type { ScheduledAlert } from '../../../src/main/owners/alerts/alert-scheduler.js';
import type { NormalizedCalendarEvent } from '../../../src/main/calendar-decoder.js';

vi.mock('@magic-apps/core/notifications', () => ({
  postNotification: vi.fn(),
}));

vi.mock('../../../src/main/owners/focus-filter/focus-filter-manager.js', () => ({
  isCalendarSilencedByFocus: vi.fn(() => false),
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isCalendarSilencedByFocus).mockReturnValue(false);
});

const alert = (event: Partial<NormalizedCalendarEvent>, leadMinutes = 5): ScheduledAlert => ({
  key: 'k',
  sourceId: 'src',
  leadMinutes,
  fireAt: new Date('2026-09-15T08:55:00Z'),
  event: {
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
    ...event,
  },
});

describe('formatLead', () => {
  it('reads naturally at each lead time the settings offer', () => {
    expect(formatLead(1)).toBe('In 1 minute');
    expect(formatLead(10)).toBe('In 10 minutes');
    expect(formatLead(0)).toBe('Starting now');
  });
});

describe('buildAlertContent', () => {
  it('puts the meeting name in the title, since that identifies the alert', () => {
    expect(buildAlertContent(alert({})).title).toBe('Standup');
  });

  it('names the call provider when there is one', () => {
    expect(
      buildAlertContent(alert({ conferenceUrl: 'https://teams.microsoft.com/l/meetup-join/x' }))
        .body,
    ).toBe('Microsoft Teams');
    expect(buildAlertContent(alert({ conferenceUrl: 'https://meet.google.com/abc' })).body).toBe(
      'Google Meet',
    );
  });

  it('falls back to the location, then to nothing', () => {
    expect(buildAlertContent(alert({ location: 'Meeting Room 3B' })).body).toBe('Meeting Room 3B');
    expect(buildAlertContent(alert({})).body).toBe('');
  });

  it('never leaves an untitled meeting blank', () => {
    expect(buildAlertContent(alert({ summary: '' })).title).toBe('(No title)');
  });
});

describe('an alert fired from a calendar that has stopped reading', () => {
  const MINUTE = 60_000;

  it('says how old the calendar behind it is', () => {
    const body = buildAlertContent(alert({}), 25 * MINUTE).body;
    expect(body).toContain('Calendar last synced 25 minutes ago');
  });

  it('carries a warning mark, so the caveat reads at a glance', () => {
    expect(buildAlertContent(alert({}), 25 * MINUTE).body.startsWith('\u26A0\uFE0E')).toBe(true);
  });

  it('says it instead of the location, not alongside it', () => {
    // Whether the meeting is still happening matters more than where it is, and macOS
    // gives a banner one body line to say it in.
    const body = buildAlertContent(alert({ location: 'Meeting Room 3B' }), 40 * MINUTE).body;
    expect(body).toContain('Calendar last synced');
    expect(body).not.toContain('Meeting Room 3B');
  });

  it('leaves an ordinary alert untouched', () => {
    // Nothing is added while the source is reading, which is almost always. A caveat on
    // every banner is noise, and noise is what stops people reading the one that matters.
    expect(buildAlertContent(alert({ location: 'Meeting Room 3B' })).body).toBe('Meeting Room 3B');
    expect(buildAlertContent(alert({})).body).toBe('');
  });
});

describe('formatSyncAge', () => {
  it('counts in minutes up to the hour', () => {
    expect(formatSyncAge(25 * 60_000)).toBe('25 minutes ago');
    expect(formatSyncAge(59 * 60_000)).toBe('59 minutes ago');
  });

  it('rounds to hours beyond that, since nobody is timing it', () => {
    expect(formatSyncAge(60 * 60_000)).toBe('about an hour ago');
    expect(formatSyncAge(3 * 60 * 60_000)).toBe('about 3 hours ago');
  });
});

describe('dispatchAlert', () => {
  it('posts the alert under its key, grouped by account', () => {
    expect(dispatchAlert(alert({}), 'work' as AccountId)).toBe(true);
    expect(postNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'k',
        title: 'Standup',
        groupId: 'magical.account.work',
        actions: [{ text: 'Snooze 5m', kind: 'snooze' }],
      }),
    );
  });

  it('offers Join when the meeting has a conference URL', () => {
    dispatchAlert(alert({ conferenceUrl: 'https://meet.google.com/abc' }), 'work' as AccountId);

    expect(postNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        actions: [
          { text: 'Join Call', kind: 'join' },
          { text: 'Snooze 5m', kind: 'snooze' },
        ],
      }),
    );
  });

  it('drops the banner when the Focus silences every calendar', () => {
    vi.mocked(isCalendarSilencedByFocus).mockReturnValue(true);

    expect(dispatchAlert(alert({ calendarIds: ['work', 'personal'] }), 'work' as AccountId)).toBe(
      false,
    );
    expect(postNotification).not.toHaveBeenCalled();
  });

  it('reports a click and an action', () => {
    const onAction = vi.fn();
    setAlertActionHandler(onAction);
    dispatchAlert(alert({}), 'work' as AccountId);

    const options = vi.mocked(postNotification).mock.calls[0][0];
    options.onClick?.();
    options.onAction?.('snooze');

    expect(onAction).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ key: 'k', accountId: 'work', action: 'open' }),
    );
    expect(onAction).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ key: 'k', accountId: 'work', action: 'snooze' }),
    );
  });
});

describe('dispatchInvite', () => {
  it('offers Yes, Maybe and No', () => {
    expect(
      dispatchInvite({
        key: 'invite_1',
        accountId: 'work' as AccountId,
        calendarIds: ['work'],
        eventId: 'evt',
        summary: 'Review',
        startTime: new Date('2026-09-15T09:00:00Z'),
        isAllDay: false,
        deepLink: 'magical://event?account=work&eid=evt',
      }),
    ).toBe(true);

    expect(postNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'invite_1',
        actions: [
          { text: 'Yes', kind: 'rsvp:yes' },
          { text: 'Maybe', kind: 'rsvp:maybe' },
          { text: 'No', kind: 'rsvp:no' },
        ],
      }),
    );
  });

  it('reports that the Focus suppressed the banner', () => {
    vi.mocked(isCalendarSilencedByFocus).mockReturnValue(true);

    expect(
      dispatchInvite({
        key: 'invite_2',
        accountId: 'work' as AccountId,
        calendarIds: ['work'],
        eventId: 'evt',
        summary: 'Review',
        startTime: new Date('2026-09-15T09:00:00Z'),
        isAllDay: false,
        deepLink: 'magical://event?account=work&eid=evt',
      }),
    ).toBe(false);
  });
});

describe('dispatchNotice', () => {
  it('posts a banner with no actions', () => {
    dispatchNotice({
      key: 'notice_1',
      accountId: 'work' as AccountId,
      title: 'Imported to Calendar',
    });

    expect(postNotification).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'notice_1', title: 'Imported to Calendar' }),
    );
    expect(vi.mocked(postNotification).mock.calls[0][0].actions).toBeUndefined();
  });
});
