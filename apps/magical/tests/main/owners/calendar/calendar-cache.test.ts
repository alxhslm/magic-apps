import type { AccountId } from '@magic-apps/core';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EVENT_TYPE, RESPONSE_DECLINED } from '../../../../src/main/calendar-decoder.js';
import type { NormalizedCalendarEvent } from '../../../../src/main/calendar-decoder.js';
import { buildEventLink, extractEid } from '../../../../src/main/event-links.js';
import { isAlertable } from '../../../../src/main/owners/alerts/alert-scheduler.js';

vi.mock('electron', async () => {
  const { makeElectronStub } = await import('../../../native-stubs.js');
  return makeElectronStub();
});

const { CalendarCache } = await import('../../../../src/main/owners/calendar/calendar-cache.js');

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'magical-cache-test-'));
const cacheFile = path.join(stateDir, 'event-cache.json');
const account = { id: 'a' as AccountId, name: 'Personal', partition: 'pa', color: '#000' };
const WIDE_RANGE = {
  start: new Date('2000-01-01T00:00:00Z'),
  end: new Date('2100-01-01T00:00:00Z'),
};
const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000);

function makeCache(cachePath = cacheFile, accounts = [account]) {
  return new CalendarCache({
    getAccounts: () => accounts,
    cachePath: () => cachePath,
  });
}

beforeEach(() => {
  fs.rmSync(cacheFile, { force: true });
});

describe('calendar cache and ledger', () => {
  const event = (id: string, start: Date, end = new Date(start.getTime() + 3_600_000)) =>
    ({
      id,
      calendarIds: ['me@work.com'],
      summary: 'Retro',
      webUrl: 'https://www.google.com/calendar/event?eid=ABC',
      created: null,
      updated: null,
      startTime: start,
      endTime: end,
      isAllDay: false,
      myResponseStatus: RESPONSE_DECLINED,
      attendees: [],
      reminders: 'unknown',
      eventType: EVENT_TYPE.DEFAULT,
    }) as NormalizedCalendarEvent;

  it('asks for the whole range until its days are marked loaded', () => {
    const cache = makeCache();
    const range = {
      start: new Date('2026-06-01T09:00:00Z'),
      end: new Date('2026-06-01T11:00:00Z'),
    };

    expect(cache.missingRangesFor(['a' as AccountId], [range]).get('a' as AccountId)).toEqual([
      range,
    ]);

    cache.markRangeLoaded('a' as AccountId, range);
    expect(cache.missingRangesFor(['a' as AccountId], [range]).size).toBe(0);
  });

  it('subtracts only the part of a day that was read', () => {
    const cache = makeCache();
    const first = {
      start: new Date('2026-06-01T09:00:00Z'),
      end: new Date('2026-06-01T11:00:00Z'),
    };
    const later = {
      start: new Date('2026-06-01T10:00:00Z'),
      end: new Date('2026-06-01T13:00:00Z'),
    };

    cache.markRangeLoaded('a' as AccountId, first);
    const gaps = cache.missingRangesFor(['a' as AccountId], [later]).get('a' as AccountId);

    expect(gaps).toHaveLength(1);
    expect(gaps![0].start.getTime()).toBe(new Date('2026-06-01T11:00:00Z').getTime() + 1);
    expect(gaps![0].end.getTime()).toBe(later.end.getTime());
  });

  it('reads a loaded day again once its entry ages past the poll interval', () => {
    const cache = makeCache();
    const range = {
      start: new Date('2026-06-01T09:00:00Z'),
      end: new Date('2026-06-01T11:00:00Z'),
    };
    cache.markRangeLoaded('a' as AccountId, range);

    const now = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now + 6 * 60 * 1000);
    try {
      expect(cache.missingRangesFor(['a' as AccountId], [range]).get('a' as AccountId)).toEqual([
        range,
      ]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('keeps events outside a fetched range and replaces the ones inside it', () => {
    const cache = makeCache();
    const range = {
      start: new Date('2026-06-01T00:00:00Z'),
      end: new Date('2026-06-30T23:59:59Z'),
    };
    const kept = event('kept', new Date('2026-07-05T09:00:00Z'));
    const cancelled = event('cancelled', new Date('2026-06-10T09:00:00Z'));

    cache.foldIntoCache('a' as AccountId, range, [kept, cancelled]);
    cache.foldIntoCache('a' as AccountId, range, []);

    expect(cache.eventsFor('a' as AccountId).map((e) => e.id)).toEqual(['kept']);
  });

  it('drops a day and its events once the retention window has passed', () => {
    const cache = makeCache();
    const start = new Date('2026-06-01T09:00:00Z');
    const range = { start, end: new Date('2026-06-01T11:00:00Z') };
    cache.markRangeLoaded('a' as AccountId, range);
    cache.foldIntoCache('a' as AccountId, range, [event('e1', start)]);

    const now = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now + 91 * 86_400_000);
    try {
      // A newer fetch keeps the account's ledger non-empty, as a live poll does.
      cache.markRangeLoaded('a' as AccountId, {
        start: new Date('2026-09-01T09:00:00Z'),
        end: new Date('2026-09-01T11:00:00Z'),
      });
      cache.pruneEventCache();
    } finally {
      nowSpy.mockRestore();
    }

    expect(cache.eventsFor('a' as AccountId)).toHaveLength(0);
  });

  it('forgets one account without touching another', () => {
    const cache = makeCache(cacheFile, [
      account,
      { id: 'b' as AccountId, name: 'Work', partition: 'pb', color: '#000' },
    ]);
    const range = {
      start: new Date('2026-06-01T09:00:00Z'),
      end: new Date('2026-06-01T11:00:00Z'),
    };
    cache.foldIntoCache('a' as AccountId, range, [event('a1', range.start)]);
    cache.foldIntoCache('b' as AccountId, range, [event('b1', range.start)]);
    cache.markRangeLoaded('a' as AccountId, range);
    cache.markRangeLoaded('b' as AccountId, range);

    cache.forgetAccount('a' as AccountId);

    expect(cache.eventsFor('a' as AccountId)).toEqual([]);
    expect(cache.eventsFor('b' as AccountId).map((e) => e.id)).toEqual(['b1']);
    expect(cache.missingRangesFor(['a' as AccountId], [range]).get('a' as AccountId)).toEqual([
      range,
    ]);
    expect(cache.missingRangesFor(['b' as AccountId], [range]).size).toBe(0);
  });
});

describe('task completion sync', () => {
  it('revives task completion state from the persisted cache', () => {
    // Finished an hour and a half ago, and so inside the days of the past the cache
    // keeps. A task dated by a fixed string ages out of that window and is never written.
    const completedAt = inHours(-1.5);
    const task: NormalizedCalendarEvent = {
      id: 'task-1',
      calendarIds: ['tasks@tasks.google.com'],
      summary: 'Pay bills',
      created: null,
      updated: null,
      startTime: inHours(-2),
      endTime: inHours(-1),
      isAllDay: false,
      eventType: EVENT_TYPE.TASK,
      isCompleted: true,
      completedAt,
      myResponseStatus: 'notInvited',
      webUrl: '',
      attendees: [],
      reminders: 'unknown',
    };

    const cache = makeCache();
    cache.foldIntoCache('a' as AccountId, WIDE_RANGE, [task]);
    cache.persistEventCache();

    const revived = makeCache().eventsFor('a' as AccountId);
    expect(revived).toHaveLength(1);
    expect(revived[0].isCompleted).toBe(true);
    expect(revived[0].completedAt?.toISOString()).toBe(completedAt.toISOString());
  });

  it('overlays tasks completion from the tasks poller', async () => {
    const cache = makeCache();
    const taskEvents: NormalizedCalendarEvent[] = [
      {
        id: 'cal-event-1',
        calendarIds: ['tasks@tasks.google.com'],
        summary: 'Call dentist',
        created: null,
        updated: null,
        startTime: new Date('2026-09-17T10:00:00Z'),
        endTime: new Date('2026-09-17T11:00:00Z'),
        isAllDay: false,
        eventType: EVENT_TYPE.TASK,
        myResponseStatus: 'notInvited',
        webUrl: '',
        attendees: [],
        reminders: 'unknown',
      },
    ];

    const tasksPoller = {
      fetchTasks: vi.fn().mockResolvedValue({
        tasksById: new Map(),
        tasks: new Map([
          [
            'cal-event-1',
            {
              taskId: 'tid-1',
              calendarEventId: 'cal-event-1',
              completed: true,
              completedAt: new Date('2026-09-17T10:15:00Z'),
            },
          ],
        ]),
        occurrences: [],
      }),
    };

    await cache.syncTasksCompletion('a' as AccountId, taskEvents, WIDE_RANGE, tasksPoller);

    expect(taskEvents[0].isCompleted).toBe(true);
    expect(taskEvents[0].completedAt?.toISOString()).toBe('2026-09-17T10:15:00.000Z');
  });

  it('preserves existing completion state if tasks poller fails', async () => {
    const cache = makeCache();
    const cached: NormalizedCalendarEvent = {
      id: 'cal-event-1',
      calendarIds: ['tasks@tasks.google.com'],
      summary: 'Call dentist',
      webUrl: '',
      created: null,
      updated: null,
      startTime: new Date(),
      endTime: new Date(),
      isAllDay: false,
      eventType: EVENT_TYPE.TASK,
      attendees: [],
      myResponseStatus: 'notInvited',
      reminders: [],
      isCompleted: true,
      completedAt: new Date('2026-09-17T10:15:00Z'),
    };
    cache.foldIntoCache('a' as AccountId, WIDE_RANGE, [cached]);

    const freshFetched: NormalizedCalendarEvent[] = [
      {
        id: 'cal-event-1',
        calendarIds: ['tasks@tasks.google.com'],
        summary: 'Call dentist',
        created: null,
        updated: null,
        startTime: new Date(),
        endTime: new Date(),
        isAllDay: false,
        eventType: EVENT_TYPE.TASK,
        myResponseStatus: 'notInvited',
        webUrl: '',
        attendees: [],
        reminders: 'unknown',
      },
    ];
    const tasksPoller = { fetchTasks: vi.fn().mockRejectedValue(new Error('Network error')) };

    await cache.syncTasksCompletion('a' as AccountId, freshFetched, WIDE_RANGE, tasksPoller);

    expect(freshFetched[0].isCompleted).toBe(true);
    expect(freshFetched[0].completedAt?.toISOString()).toBe('2026-09-17T10:15:00.000Z');
  });

  it('clears a cached tick the sync does not confirm', async () => {
    const cache = makeCache();
    const cached: NormalizedCalendarEvent = {
      id: 'cal-event-1',
      calendarIds: ['tasks@tasks.google.com'],
      summary: 'Call dentist',
      webUrl: '',
      created: null,
      updated: null,
      startTime: new Date(),
      endTime: new Date(),
      isAllDay: false,
      eventType: EVENT_TYPE.TASK,
      attendees: [],
      myResponseStatus: 'notInvited',
      reminders: [],
      isCompleted: true,
      completedAt: new Date('2026-09-17T10:15:00Z'),
    };
    cache.foldIntoCache('a' as AccountId, WIDE_RANGE, [cached]);

    const freshFetched: NormalizedCalendarEvent[] = [
      {
        id: 'cal-event-1',
        calendarIds: ['tasks@tasks.google.com'],
        summary: 'Call dentist',
        created: null,
        updated: null,
        startTime: new Date(),
        endTime: new Date(),
        isAllDay: false,
        eventType: EVENT_TYPE.TASK,
        myResponseStatus: 'notInvited',
        webUrl: '',
        attendees: [],
        reminders: 'unknown',
      },
    ];

    // The task was reopened in the browser, so Google's answer no longer holds it as
    // complete. Without this the popover greyed the row out for good.
    const tasksPoller = {
      fetchTasks: vi.fn().mockResolvedValue({
        tasksById: new Map(),
        tasks: new Map([
          [
            'cal-event-1',
            {
              taskId: 'tid-1',
              calendarEventId: 'cal-event-1',
              completed: false,
              completedAt: null,
            },
          ],
        ]),
        occurrences: [],
      }),
    };

    await cache.syncTasksCompletion('a' as AccountId, freshFetched, WIDE_RANGE, tasksPoller);

    expect(freshFetched[0].isCompleted).toBe(false);
    expect(freshFetched[0].completedAt).toBeNull();
  });

  it('keeps a completion the user just asked for when the sync has not caught up', async () => {
    const cache = makeCache();
    const task: NormalizedCalendarEvent = {
      id: 'cal-event-1',
      calendarIds: ['tasks@tasks.google.com'],
      summary: 'Call dentist',
      created: null,
      updated: null,
      startTime: new Date(),
      endTime: new Date(),
      isAllDay: false,
      eventType: EVENT_TYPE.TASK,
      myResponseStatus: 'notInvited',
      webUrl: '',
      attendees: [],
      reminders: 'unknown',
    };
    cache.foldIntoCache('a' as AccountId, WIDE_RANGE, [task]);
    const cached = cache.findEvent('a' as AccountId, 'cal-event-1')!;
    cache.applyLocalCompletion('a' as AccountId, cached, true);

    // Google Tasks has not recorded the click yet, and the poll that follows it answers
    // in well under a second.
    const tasksPoller = {
      fetchTasks: vi
        .fn()
        .mockResolvedValue({ tasks: new Map(), tasksById: new Map(), occurrences: [] }),
    };

    await cache.syncTasksCompletion('a' as AccountId, [cached], WIDE_RANGE, tasksPoller);

    expect(cached.isCompleted).toBe(true);
  });

  it('lets the sync settle a completion once the grace window has passed', async () => {
    const cache = makeCache();
    const task: NormalizedCalendarEvent = {
      id: 'cal-event-1',
      calendarIds: ['tasks@tasks.google.com'],
      summary: 'Call dentist',
      created: null,
      updated: null,
      startTime: new Date(),
      endTime: new Date(),
      isAllDay: false,
      eventType: EVENT_TYPE.TASK,
      myResponseStatus: 'notInvited',
      webUrl: '',
      attendees: [],
      reminders: 'unknown',
    };
    cache.foldIntoCache('a' as AccountId, WIDE_RANGE, [task]);
    const cached = cache.findEvent('a' as AccountId, 'cal-event-1')!;
    cache.applyLocalCompletion('a' as AccountId, cached, true);

    const now = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now + 31 * 1000);
    try {
      // Google holds the task open: the completion never reached it.
      const tasksPoller = {
        fetchTasks: vi.fn().mockResolvedValue({
          tasksById: new Map(),
          tasks: new Map([
            [
              'cal-event-1',
              {
                taskId: 'tid-1',
                calendarEventId: 'cal-event-1',
                completed: false,
                completedAt: null,
              },
            ],
          ]),
          occurrences: [],
        }),
      };

      await cache.syncTasksCompletion('a' as AccountId, [cached], WIDE_RANGE, tasksPoller);
    } finally {
      nowSpy.mockRestore();
    }

    expect(cached.isCompleted).toBe(false);
  });

  it('clears a cached tick for a task the sync never mentions', async () => {
    const cache = makeCache();
    const cached: NormalizedCalendarEvent = {
      id: 'cal-event-1',
      calendarIds: ['tasks@tasks.google.com'],
      summary: 'Call dentist',
      webUrl: '',
      created: null,
      updated: null,
      startTime: new Date(),
      endTime: new Date(),
      isAllDay: false,
      eventType: EVENT_TYPE.TASK,
      attendees: [],
      myResponseStatus: 'notInvited',
      reminders: [],
      isCompleted: true,
      completedAt: new Date('2026-09-17T10:15:00Z'),
    };
    cache.foldIntoCache('a' as AccountId, WIDE_RANGE, [cached]);

    const freshFetched: NormalizedCalendarEvent[] = [
      {
        id: 'cal-event-1',
        calendarIds: ['tasks@tasks.google.com'],
        summary: 'Call dentist',
        created: null,
        updated: null,
        startTime: new Date(),
        endTime: new Date(),
        isAllDay: false,
        eventType: EVENT_TYPE.TASK,
        myResponseStatus: 'notInvited',
        webUrl: '',
        attendees: [],
        reminders: 'unknown',
      },
      {
        id: 'cal-event-2',
        calendarIds: ['tasks@tasks.google.com'],
        summary: 'Book dentist',
        created: null,
        updated: null,
        startTime: new Date(),
        endTime: new Date(),
        isAllDay: false,
        eventType: EVENT_TYPE.TASK,
        myResponseStatus: 'notInvited',
        webUrl: '',
        attendees: [],
        reminders: 'unknown',
      },
    ];

    // The sync names the second task, so it is plainly an answer about this account's
    // tasks, and the first one's absence from it means something.
    const tasksPoller = {
      fetchTasks: vi.fn().mockResolvedValue({
        tasksById: new Map(),
        tasks: new Map([
          [
            'cal-event-2',
            {
              taskId: 'tid-2',
              calendarEventId: 'cal-event-2',
              completed: false,
              completedAt: null,
            },
          ],
        ]),
        occurrences: [],
      }),
    };

    await cache.syncTasksCompletion('a' as AccountId, freshFetched, WIDE_RANGE, tasksPoller);

    expect(freshFetched[0].isCompleted).toBe(false);
    expect(freshFetched[0].completedAt).toBeNull();
  });

  it('draws an occurrence of a recurring task, which the calendar feed never carries', async () => {
    const cache = makeCache();
    const tasksPoller = {
      fetchTasks: vi.fn().mockResolvedValue({
        tasksById: new Map(),
        tasks: new Map(),
        occurrences: [
          {
            taskId: 'occurrence-1',
            title: 'Weekly review',
            recurrenceId: 'rec-1',
            startTime: new Date('2026-09-23T16:30:00Z'),
            isAllDay: false,
            timezone: 'Europe/London',
            completed: false,
            completedAt: null,
          },
        ],
      }),
    };

    const fetched: NormalizedCalendarEvent[] = [];
    await cache.syncTasksCompletion('a' as AccountId, fetched, WIDE_RANGE, tasksPoller);

    expect(fetched).toHaveLength(1);
    expect(fetched[0].summary).toBe('Weekly review');
    expect(fetched[0].eventType).toBe(EVENT_TYPE.TASK);
    expect(fetched[0].calendarIds).toEqual(['tasks@tasks.google.com']);
    expect(fetched[0].startTime.toISOString()).toBe('2026-09-23T16:30:00.000Z');
    // An hour, the way Google draws a task with a time of day.
    expect(fetched[0].endTime.getTime() - fetched[0].startTime.getTime()).toBe(3_600_000);
    expect(fetched[0].fromTasksSync).toBe(true);
    // The grid names an occurrence's chip by its Tasks id, which is what lets a link
    // reach it and the complete control be driven on it.
    expect(fetched[0].chipEid).toBe('tasks_occurrence-1');
    expect(buildEventLink(fetched[0], 'a' as AccountId)).toContain('eid=tasks_occurrence-1');
  });

  it('draws the tasks Google draws nowhere, finished one included, and never duplicates a bound one', async () => {
    const cache = makeCache();

    // Two tasks the read holds: one Google draws on the calendar, and one date-only task
    // it draws nowhere. A third is finished, and Tasks holds no row to draw for it.
    const tasksPoller = {
      fetchTasks: vi.fn().mockResolvedValue({
        tasks: new Map([
          [
            'cal-event-1',
            {
              taskId: 'tid-bound',
              calendarEventId: 'cal-event-1',
              completed: false,
              completedAt: null,
            },
          ],
        ]),
        tasksById: new Map([
          [
            'tid-bound',
            {
              taskId: 'tid-bound',
              title: 'Book the dentist',
              calendarEventId: 'cal-event-1',
              startTime: new Date('2026-09-23T16:30:00Z'),
              isAllDay: false,
              completed: false,
              completedAt: null,
            },
          ],
          [
            'tid-date-only',
            {
              taskId: 'tid-date-only',
              title: 'Post the form',
              calendarEventId: null,
              startTime: new Date('2026-09-24T00:00:00Z'),
              isAllDay: true,
              completed: false,
              completedAt: null,
            },
          ],
          [
            'tid-finished',
            {
              taskId: 'tid-finished',
              title: 'Pay the invoice',
              calendarEventId: null,
              startTime: new Date('2026-09-24T00:00:00Z'),
              isAllDay: true,
              completed: true,
              completedAt: new Date('2026-09-24T09:00:00Z'),
            },
          ],
        ]),
        occurrences: [],
      }),
    };

    const fetched: NormalizedCalendarEvent[] = [];
    await cache.syncTasksCompletion('a' as AccountId, fetched, WIDE_RANGE, tasksPoller);

    // The bound task is already drawn from the range feed under the event it is drawn as,
    // so it is skipped here: drawing it again would list it twice. Both of the tasks
    // Google draws nowhere are added, the finished one included, because what hides a
    // completed task is the popover's own setting rather than this.
    expect(fetched).toHaveLength(2);
    const open = fetched.find((e) => e.id === 'tid-date-only');
    const finished = fetched.find((e) => e.id === 'tid-finished');
    if (!open || !finished) throw new Error('both unbound tasks should be drawn');

    expect(open.summary).toBe('Post the form');
    expect(open.eventType).toBe(EVENT_TYPE.TASK);
    expect(open.calendarIds).toEqual(['tasks@tasks.google.com']);
    expect(open.fromTasksSync).toBe(true);
    expect(open.isAllDay).toBe(true);
    expect(open.startTime.toISOString()).toBe('2026-09-24T00:00:00.000Z');
    // A day, the way Google draws a task with a date and no time of day.
    expect(open.endTime.getTime() - open.startTime.getTime()).toBe(86_400_000);
    // The grid draws it under the Tasks id, which the link and task write resolve through.
    expect(open.chipEid).toBe('tasks_tid-date-only');
    expect(extractEid(open)).toBe('tasks_tid-date-only');
    expect(buildEventLink(open, 'a' as AccountId)).toContain('eid=tasks_tid-date-only');

    // Ticked off, and still a row: the tick has to have something to undo it from.
    expect(finished.chipEid).toBe('tasks_tid-finished');
    expect(finished.isCompleted).toBe(true);
    expect(finished.completedAt?.toISOString()).toBe('2026-09-24T09:00:00.000Z');
  });

  it('alerts an occurrence at its own time, the way a one-off task does', async () => {
    const cache = makeCache();
    const tasksPoller = {
      fetchTasks: vi.fn().mockResolvedValue({
        tasksById: new Map(),
        tasks: new Map(),
        occurrences: [
          {
            taskId: 'occurrence-1',
            title: 'Weekly review',
            recurrenceId: 'rec-1',
            startTime: new Date('2026-09-23T16:30:00Z'),
            isAllDay: false,
            timezone: 'Europe/London',
            completed: false,
            completedAt: null,
          },
        ],
      }),
    };

    const fetched: NormalizedCalendarEvent[] = [];
    await cache.syncTasksCompletion('a' as AccountId, fetched, WIDE_RANGE, tasksPoller);

    // A due time is the moment, not some minutes before it, and the global lead would
    // make it the latter.
    expect(fetched[0].reminders).toEqual([0]);
    expect(isAlertable(fetched[0])).toBe(true);
  });

  it('leaves out an occurrence that falls outside the range being fetched', async () => {
    const cache = makeCache();
    const tasksPoller = {
      fetchTasks: vi.fn().mockResolvedValue({
        tasksById: new Map(),
        tasks: new Map(),
        occurrences: [
          {
            taskId: 'occurrence-far',
            title: 'Weekly review',
            recurrenceId: 'rec-1',
            startTime: new Date('2027-05-01T09:00:00Z'),
            isAllDay: false,
            timezone: 'Europe/London',
            completed: false,
            completedAt: null,
          },
        ],
      }),
    };

    const fetched: NormalizedCalendarEvent[] = [];
    await cache.syncTasksCompletion(
      'a' as AccountId,
      fetched,
      {
        start: new Date('2026-09-01T00:00:00Z'),
        end: new Date('2026-10-01T00:00:00Z'),
      },
      tasksPoller,
    );

    expect(fetched).toHaveLength(0);
  });

  it('leaves every tick alone when the sync names none of the tasks', async () => {
    const cache = makeCache();
    const task: NormalizedCalendarEvent = {
      id: 'cal-event-1',
      calendarIds: ['tasks@tasks.google.com'],
      summary: 'Call dentist',
      created: null,
      updated: null,
      startTime: new Date(),
      endTime: new Date(),
      isAllDay: false,
      eventType: EVENT_TYPE.TASK,
      isCompleted: true,
      completedAt: new Date('2026-09-17T10:15:00Z'),
      myResponseStatus: 'notInvited',
      webUrl: '',
      attendees: [],
      reminders: 'unknown',
    };
    cache.foldIntoCache('a' as AccountId, WIDE_RANGE, [task]);
    const cached = cache.findEvent('a' as AccountId, 'cal-event-1')!;

    // Tasks holds a record for an open task as much as a finished one, so an answer
    // naming none of them is a decode that failed rather than an empty account.
    const tasksPoller = {
      fetchTasks: vi
        .fn()
        .mockResolvedValue({ tasks: new Map(), tasksById: new Map(), occurrences: [] }),
    };

    await cache.syncTasksCompletion('a' as AccountId, [cached], WIDE_RANGE, tasksPoller);

    expect(cached.isCompleted).toBe(true);
  });
});
