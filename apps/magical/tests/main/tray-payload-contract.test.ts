import type { AccountId } from '@magic-apps/core';
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { buildTrayPayload } from '../../src/main/tray-payload.js';

describe('Magical Tray Payload Contracts', () => {
  const fixturesDir = path.join(__dirname, '../fixtures');

  it('validates tray-update.json structure matches the schema emitted by tray-payload.ts', () => {
    const raw = fs.readFileSync(path.join(fixturesDir, 'tray-update.json'), 'utf8');
    const fixture = JSON.parse(raw);

    expect(Array.isArray(fixture.accounts)).toBe(true);
    expect(fixture.accounts.length).toBeGreaterThan(0);
    for (const acc of fixture.accounts) {
      expect(typeof acc.id).toBe('string');
      expect(typeof acc.name).toBe('string');
      expect(typeof acc.color).toBe('string');
      expect(typeof acc.unreadCount).toBe('number');
      expect(typeof acc.email).toBe('string');
      expect(typeof acc.needsAuth).toBe('boolean');
    }

    expect(Array.isArray(fixture.calendars)).toBe(true);
    for (const cal of fixture.calendars) {
      expect(typeof cal.id).toBe('string');
      expect(typeof cal.accountId).toBe('string');
      expect(typeof cal.name).toBe('string');
      expect(typeof cal.colorHex).toBe('string');
    }

    expect(Array.isArray(fixture.events)).toBe(true);
    expect(fixture.events.length).toBeGreaterThan(0);
    for (const ev of fixture.events) {
      expect(typeof ev.id).toBe('string');
      expect(typeof ev.accountId).toBe('string');
      expect(Array.isArray(ev.calendarIds)).toBe(true);
      expect(typeof ev.summary).toBe('string');
      expect(typeof ev.startTime).toBe('number');
      expect(typeof ev.endTime).toBe('number');
      expect(typeof ev.isAllDay).toBe('boolean');
      expect(typeof ev.eventType).toBe('number');
      expect(typeof ev.colorHex).toBe('string');
      expect(typeof ev.myResponseStatus).toBe('number');
      if (ev.conferenceUrl !== undefined) expect(typeof ev.conferenceUrl).toBe('string');
      if (ev.location !== undefined) expect(typeof ev.location).toBe('string');
      if (ev.isCompleted !== undefined) expect(typeof ev.isCompleted).toBe('boolean');
      if (ev.deepLink !== undefined) expect(typeof ev.deepLink).toBe('string');
      if (ev.webUrl !== undefined) expect(typeof ev.webUrl).toBe('string');
    }

    expect(typeof fixture.activeAccountId).toBe('string');
    expect(typeof fixture.isCalendarCollapsed).toBe('boolean');
    expect(typeof fixture.isOffline).toBe('boolean');
    expect(typeof fixture.menuBarDisplayMode).toBe('string');
    expect(typeof fixture.showMenuBarAccountColor).toBe('boolean');
    expect(Array.isArray(fixture.hiddenCalendars)).toBe(true);
    expect(typeof fixture.hiddenCalendarsRevision).toBe('number');
    expect(typeof fixture.showCompletedTasks).toBe('boolean');
    expect(typeof fixture.showDeclinedEvents).toBe('boolean');
  });

  it('builds tray.update matching wire schema and includes lastSyncedAt for stalled accounts', () => {
    const account = {
      id: 'account_work' as AccountId,
      name: 'Work',
      partition: 'persist:magical_work',
      color: '#0096ff',
      unreadCount: 0,
      email: 'taylor@example.com',
      calendarIds: ['taylor@example.com'],
    };

    const event = {
      id: 'evt_standup_001',
      summary: 'Standup',
      startTime: new Date(1789750800000),
      endTime: new Date(1789752600000),
      isAllDay: false,
      calendarIds: ['taylor@example.com'],
      eventType: 0,
      colorHex: '#039be5',
      myResponseStatus: 3,
      conferenceUrl: 'https://meet.google.com/abc-defg-hij',
      location: 'Room 3B',
      organizerEmail: 'lead@example.com',
      webUrl: 'https://calendar.google.com/event?eid=abc',
      created: null,
      updated: null,
      attendees: [],
      reminders: 'unknown' as const,
    };

    const payload = buildTrayPayload({
      accounts: [account],
      events: new Map([
        [
          'account_work' as AccountId,
          [
            event as unknown as import('../../src/main/calendar-decoder.js').NormalizedCalendarEvent,
          ],
        ],
      ]),
      health: new Map([['account_work' as AccountId, 'offline']]),
      lastSyncedAt: new Map([['account_work' as AccountId, 1789750800000]]),
      visibleRangeStartMs: null,
      visibleRangeEndMs: null,
      now: 1789750800000,
      pendingByAccount: new Map(),
      getActiveAccountId: () => 'account_work' as AccountId,
      settings: {
        isCalendarCollapsed: false,
        menuBarDisplayMode: 'iconOnly',
        showMenuBarAccountColor: true,
        hiddenCalendars: [],
        hiddenCalendarsRevision: 0,
        showCompletedTasks: true,
        showDeclinedEvents: true,
      },
    });

    expect(payload).toEqual(
      expect.objectContaining({
        accounts: [
          {
            id: 'account_work',
            name: 'Work',
            color: '#0096ff',
            email: 'taylor@example.com',
            unreadCount: 0,
            needsAuth: false,
          },
        ],
        events: [
          expect.objectContaining({
            id: 'evt_standup_001',
            accountId: 'account_work',
            summary: 'Standup',
            startTime: 1789750800000,
            endTime: 1789752600000,
            isAllDay: false,
            eventType: 0,
            colorHex: '#039be5',
            myResponseStatus: 3,
            conferenceUrl: 'https://meet.google.com/abc-defg-hij',
            location: 'Room 3B',
            organizerEmail: 'lead@example.com',
          }),
        ],
        activeAccountId: 'account_work',
        isOffline: true,
        lastSyncedAt: 1789750800000,
        isCalendarCollapsed: false,
        menuBarDisplayMode: 'iconOnly',
        showMenuBarAccountColor: true,
        showCompletedTasks: true,
        showDeclinedEvents: true,
      }),
    );
  });
});
