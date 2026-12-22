import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { createLogger } from '@magic-apps/core/logger';
import { readSecretFile, writeSecretFile } from '@magic-apps/core';
import { collapseWorkingLocations } from './working-locations.js';
import {
  EVENT_TYPE,
  TASK_CHIP_PREFIX,
  TASKS_CALENDAR_ID,
  type NormalizedCalendarEvent,
} from './calendar-decoder.js';
import {
  TasksRateLimitedError,
  TasksRefusedError,
  type TaskEntry,
  type TaskOccurrence,
  type TaskState,
} from './tasks-decoder.js';
import type { TasksPoller } from './tasks-poller.js';
import type { CalendarAccount } from './accounts.js';

const log = createLogger('CalendarCache');

/**
 * How long a completion the user has just asked for outlives a sync that disagrees.
 *
 * Long enough for Google Tasks to record a change driven through Calendar's UI, short
 * enough that a completion made in the browser and retracted there still settles within
 * one poll.
 */
const COMPLETION_GRACE_MS = 30 * 1000;

/**
 * How long a ledger entry counts as loaded.
 *
 * Only days outside the baseline window reach the ledger at all — the service subtracts
 * the window the poll owns first — so this is the life of a paged day. Without it, a
 * month the user paged to once was never read again for the rest of the launch, and a
 * meeting cancelled on the server after that first read stayed on screen every time they
 * paged back to it. A day read more recently than this is served from the cache; an
 * older one is fetched again.
 *
 * Set to the mains poll interval: the baseline is refreshed that often, so a paged day is
 * held to the same standard as a day inside the window.
 */
const LOADED_TTL_MS = 5 * 60 * 1000;

/**
 * How much of the event cache is written to disk, either side of now.
 *
 * Far less than the poll window, which runs 90 days back and a year ahead. What the cache
 * has to survive a restart for is the day in front of the user: the alerts that fire from
 * it, and an agenda that opens on today rather than on nothing. A year of events would be
 * megabytes written every poll to answer a month nobody is looking at.
 *
 * Paging beyond it while offline shows nothing, which the banner already accounts for.
 */
const CACHED_DAYS_PAST = 7;
const CACHED_DAYS_AHEAD = 60;

/**
 * How long a calendar day stays loaded after the last fetch that read it.
 *
 * The cache can only drop a day once it knows the day was read, and it knows
 * that because every fetch records the days it covered. A day inside the poll
 * window is re-recorded on every poll, so it never ages; a day fetched by
 * paging, or one the window has since rolled past, ages from the last time it
 * was read and is dropped after this long. Paging back to a dropped day
 * re-fetches it, which is what already happens for a day this session has not
 * loaded.
 */
const LOADED_RETENTION_DAYS = 90;

/** One day, in the same units `loadedDays` keys on. */
const MS_PER_DAY = 86_400_000;

/** How long a task with a time of day is drawn for, the way Google draws one. */
const TASK_DURATION_MS = 60 * 60 * 1000;

/**
 * One event, as it survives a restart.
 *
 * Dates go over as epoch milliseconds because `JSON.parse` gives strings back, and an
 * event whose `startTime` is a string alerts at `NaN`. Everything else round-trips as
 * itself.
 */
type PersistedEvent = Omit<
  NormalizedCalendarEvent,
  'created' | 'updated' | 'startTime' | 'endTime' | 'completedAt'
> & {
  created: number | null;
  updated: number | null;
  startTime: number;
  endTime: number;
  completedAt?: number | null;
};

interface PersistedEventCache {
  /** Keyed by account id, as `cachedEvents` is. */
  events: Record<string, PersistedEvent[]>;
}

/**
 * One calendar day a fetch has read, and how much of it.
 *
 * The span matters because a paged request rarely starts and ends on midnight: a fetch
 * that covers only the first hour of a day must not let a later request skip the rest of
 * it. `at` is the last time any fetch touched the day, which is what the retention sweep
 * ages against.
 */
interface LoadedDay {
  at: number;
  /** The part of the day covered, as epoch milliseconds, clamped to the day. */
  from: number;
  to: number;
}

export interface TimeRange {
  start: Date;
  end: Date;
}

/** The occurrences of recurring tasks that fall in a range, as events to draw. */
function occurrencesInRange(
  occurrences: TaskOccurrence[],
  range: TimeRange,
): NormalizedCalendarEvent[] {
  const events: NormalizedCalendarEvent[] = [];

  for (const occurrence of occurrences) {
    const startTime = occurrence.startTime;
    const endTime = new Date(
      startTime.getTime() + (occurrence.isAllDay ? 86_400_000 : TASK_DURATION_MS),
    );
    if (endTime < range.start || startTime > range.end) continue;

    events.push({
      // The Tasks id of this occurrence, which Google gives each one of its own.
      id: occurrence.taskId,
      calendarIds: [TASKS_CALENDAR_ID],
      summary: occurrence.title,
      // No Calendar event id exists for an occurrence, and so no `webUrl` to read one
      // out of. The grid still draws a chip for it, under the Tasks id.
      webUrl: '',
      chipEid: `${TASK_CHIP_PREFIX}${occurrence.taskId}`,
      created: null,
      updated: null,
      startTime,
      endTime,
      isAllDay: occurrence.isAllDay,
      timezone: occurrence.timezone,
      attendees: [],
      eventType: EVENT_TYPE.TASK,
      myResponseStatus: 'notInvited',
      // At the task's own time, which is what a one-off task carries from the calendar
      // wire. The occurrence record says nothing about notifications, and the global
      // lead would warn about a task some minutes before it is due, which is not what a
      // due time means.
      reminders: [0],
      fromTasksSync: true,
      isCompleted: occurrence.completed,
      completedAt: occurrence.completedAt,
    });
  }

  return events;
}

/** The tasks Google draws nowhere, as events to draw. */
function unboundTasksInRange(
  tasks: Iterable<TaskEntry>,
  range: TimeRange,
): NormalizedCalendarEvent[] {
  const events: NormalizedCalendarEvent[] = [];

  for (const task of tasks) {
    if (task.calendarEventId) continue;

    const startTime = task.startTime;
    if (!startTime) continue;

    const endTime = new Date(startTime.getTime() + (task.isAllDay ? 86_400_000 : TASK_DURATION_MS));
    if (endTime < range.start || startTime > range.end) continue;

    events.push({
      // The Tasks id, which is the only handle on a task Google draws nowhere.
      id: task.taskId,
      calendarIds: [TASKS_CALENDAR_ID],
      summary: task.title,
      // No Calendar event exists for it and so no `webUrl` to read an `eid` out of. The
      // grid still draws a chip for it, under the Tasks id, which is what a link reaches
      // it by and what the task write resolves through.
      webUrl: '',
      chipEid: `${TASK_CHIP_PREFIX}${task.taskId}`,
      created: null,
      updated: null,
      startTime,
      endTime,
      isAllDay: task.isAllDay,
      timezone: task.timezone,
      attendees: [],
      eventType: EVENT_TYPE.TASK,
      myResponseStatus: 'notInvited',
      // At the task's own time, which is what a one-off task carries from the calendar
      // wire. The occurrence path sends the same, and for the same reason.
      reminders: [0],
      fromTasksSync: true,
      isCompleted: task.completed,
      completedAt: task.completedAt,
    });
  }

  return events;
}

export interface CalendarCacheOptions {
  /** The configured accounts, used to drop cache entries for accounts that have gone. */
  getAccounts: () => CalendarAccount[];
  /** Where `event-cache.json` lives. Defaults to Electron's userData directory. */
  cachePath?: () => string;
}

/**
 * Owns the event cache and the loaded-day ledger for every account.
 *
 * A fetched range is authoritative over the days it covers and nothing else. The ledger
 * records which part of each calendar day a fetch covered and when, so a paged day is
 * served only while its entry is younger than the poll interval, and the rest ages out.
 * The cache also settles task completion against Google Tasks and persists the events
 * near now across launches.
 */
export class CalendarCache {
  private cachedEvents = new Map<string, NormalizedCalendarEvent[]>();
  /**
   * Which calendar days have been read, per account, as epoch-day -> the part of the
   * day last covered and when. Absent for an account that has never been polled,
   * which is why `pruneEventCache` leaves such a cache alone. See `markRangeLoaded`.
   */
  private loadedDays = new Map<string, Map<number, LoadedDay>>();
  /**
   * Completions the user has just asked for, as `<accountId>:<eventId>` against the
   * moment a sync may start overruling them.
   */
  private recentCompletions = new Map<string, number>();
  private readonly getAccounts: () => CalendarAccount[];
  private readonly cachePath: () => string;

  constructor(options: CalendarCacheOptions) {
    this.getAccounts = options.getAccounts;
    this.cachePath = options.cachePath ?? defaultEventCachePath;
    const loaded = this.loadEventCache();
    this.cachedEvents = loaded.cache;
    if (loaded.pruned) this.persistEventCache();
  }

  public getEvents(): Map<string, NormalizedCalendarEvent[]> {
    return this.cachedEvents;
  }

  public eventsFor(accountId: string): NormalizedCalendarEvent[] {
    return this.cachedEvents.get(accountId) ?? [];
  }

  public findEvent(accountId: string, eventId: string): NormalizedCalendarEvent | undefined {
    return this.cachedEvents.get(accountId)?.find((e) => e.id === eventId);
  }

  /** Takes one event out of the cache, as an optimistic delete does. */
  public removeEvent(accountId: string, eventId: string): void {
    const calendarEvents = this.cachedEvents.get(accountId) ?? [];
    this.cachedEvents.set(
      accountId,
      calendarEvents.filter((e) => e.id !== eventId),
    );
  }

  /**
   * Writes a completion the user has just asked for straight into the cache, before
   * Google has been asked about it.
   *
   * The menu bar has to redraw now, and the Tasks poller is the only thing that
   * actually knows. So this holds only until the next sync that answers, which
   * rewrites it either way.
   */
  public applyLocalCompletion(
    accountId: string,
    event: NormalizedCalendarEvent,
    completed: boolean,
  ): void {
    event.isCompleted = completed;
    event.completedAt = completed ? new Date() : null;
    this.recentCompletions.set(`${accountId}:${event.id}`, Date.now() + COMPLETION_GRACE_MS);
  }

  /**
   * What each account still has to read to answer a request, keyed by account.
   *
   * The service subtracts the baseline window first, because the poll owns those days and
   * keeps them current; what is left is then cut against the days the ledger says that
   * account has already read. A range loaded for every account yields an empty map, which
   * is how a second page to the same month issues no request at all.
   *
   * Per account rather than one shared set of ranges: one account that paged to a month
   * must not be asked for it again because another has never read it, and a read is
   * authoritative only over the range it covered, so the two cannot share a fetch.
   */
  public missingRangesFor(
    accountIds: Iterable<string>,
    beyond: TimeRange[],
  ): Map<string, TimeRange[]> {
    const missing = new Map<string, TimeRange[]>();
    if (beyond.length === 0) return missing;
    for (const accountId of accountIds) {
      const gaps = beyond.flatMap((piece) => this.subtractLoadedDays(accountId, piece));
      if (gaps.length > 0) missing.set(accountId, gaps);
    }
    return missing;
  }

  /**
   * Cuts the days an account has already loaded out of one range, returning the gaps.
   *
   * A day is only subtracted as far as it was actually read, so a fetch that stopped an
   * hour into a day leaves the rest of it to be asked for again. A run of uncovered time
   * keeps the requested boundary at whichever end of the range it reaches, so a request
   * that does read anything is still read over exactly the span asked for rather than
   * snapped to midnight.
   */
  private subtractLoadedDays(accountId: string, range: TimeRange): TimeRange[] {
    const days = this.loadedDays.get(accountId);
    // An account with no ledger has read nothing this launch, so nothing is missing from
    // the request: it all is.
    if (!days || days.size === 0) return [range];

    const now = Date.now();
    const gaps: TimeRange[] = [];
    const endMs = range.end.getTime();
    let cursor = range.start.getTime();
    const day = new Date(range.start);
    day.setHours(0, 0, 0, 0);
    while (cursor <= endMs && day.getTime() <= endMs) {
      const covered = days.get(this.dayKey(day));
      // A ledger entry ages. Only days outside the baseline reach this function, so the check
      // costs the poll nothing; for a paged day it is the difference between serving a copy that
      // may name a cancelled meeting and reading the day again.
      if (covered && now - covered.at <= LOADED_TTL_MS) {
        const from = Math.max(covered.from, cursor);
        const to = Math.min(covered.to, endMs);
        if (from > cursor) gaps.push({ start: new Date(cursor), end: new Date(from - 1) });
        if (to >= cursor) cursor = to + 1;
      }
      day.setDate(day.getDate() + 1);
    }
    if (cursor <= endMs) gaps.push({ start: new Date(cursor), end: range.end });
    return gaps;
  }

  /**
   * Folds a fetched range into an account's cache and returns the merged list.
   *
   * A read is authoritative over the range it covered and over nothing else. Everything
   * overlapping that range comes from the fresh result alone, so an event cancelled on
   * the server disappears rather than lingering; so does a stale entry no key can evict,
   * such as the generated instance id of an all-day occurrence the user has converted to
   * a timed event. Everything outside the range is kept, because this read says nothing
   * about it.
   *
   * That second half is what lets the poll stay at the baseline. A month the user paged
   * to sits outside every subsequent poll, and dropping it would make paging useless:
   * what you fetched would vanish seconds later. So the stored events are what has been
   * fetched, which is a wider thing than what the poll covers. It is bounded by
   * `pruneEventCache` rather than by the process: a day is kept while a fetch has covered
   * it recently, and the months the user visits and the history the window rolls off age
   * out with it.
   */
  public foldIntoCache(
    accountId: string,
    range: TimeRange,
    fetched: NormalizedCalendarEvent[],
  ): NormalizedCalendarEvent[] {
    const byId = new Map<string, NormalizedCalendarEvent>();
    for (const e of this.cachedEvents.get(accountId) ?? []) {
      if (e.endTime >= range.start && e.startTime <= range.end) continue;
      byId.set(e.id, e);
    }
    for (const e of fetched) byId.set(e.id, e);
    // One working location per day, the way Google draws them. It has to run over the
    // merged list rather than the fetched one: the entry a one-off replaces can have come
    // from an earlier poll and be sitting in the cache.
    const merged = collapseWorkingLocations(
      [...byId.values()].sort((a, b) => a.startTime.getTime() - b.startTime.getTime()),
    );
    this.cachedEvents.set(accountId, merged);
    return merged;
  }

  /**
   * Settles the task events of a fetched range against Google Tasks, and adds the
   * occurrences of recurring tasks, which the range carries nothing about.
   *
   * The calendar wire carries no completion at all, so a freshly fetched task event
   * arrives blank and would un-tick itself on every poll. The cached state is copied
   * over first to stop that, and the sync then settles it.
   *
   * `events` is appended to, since the caller folds it into the cache.
   */
  public async syncTasksCompletion(
    accountId: string,
    events: NormalizedCalendarEvent[],
    range: TimeRange,
    tasksPoller: Pick<TasksPoller, 'fetchTasks'> | undefined,
  ): Promise<void> {
    if (!tasksPoller) return;

    const taskEvents = events.filter((e) => e.eventType === EVENT_TYPE.TASK);

    const existing = new Map((this.cachedEvents.get(accountId) ?? []).map((e) => [e.id, e]));
    for (const event of taskEvents) {
      const cached = existing.get(event.id);
      if (!cached) continue;
      event.isCompleted = cached.isCompleted;
      event.completedAt = cached.completedAt;
    }

    let tasks: Map<string, TaskState>;
    let tasksById: Map<string, TaskEntry>;
    let occurrences: TaskOccurrence[];
    try {
      ({ tasks, tasksById, occurrences } = await tasksPoller.fetchTasks());
    } catch (err) {
      // The cached state stands. It is the last thing Google actually said, and
      // guessing is worse than showing it.
      //
      // A refusal or a rate limit has already been said once by the poller and is paused
      // there, so it is not repeated here on every poll; a decode or network failure is
      // worth a line each time it happens.
      if (!(err instanceof TasksRefusedError) && !(err instanceof TasksRateLimitedError)) {
        log.warn(`could not sync tasks completion for ${accountId}:`, err);
      }
      return;
    }

    for (const event of occurrencesInRange(occurrences, range)) {
      events.push(event);
    }

    for (const event of unboundTasksInRange(tasksById.values(), range)) {
      events.push(event);
    }

    if (taskEvents.length === 0) return;

    // An answer that recognises none of the tasks on the calendar is a decode that
    // failed, not an account with nothing in it: Tasks holds a record for an open task
    // as much as a finished one. Settling on it would clear every tick the user has.
    const named = taskEvents.filter(
      (e) => tasks.has(e.id) || tasks.has(e.id.split('_')[0]) || tasksById.has(e.id),
    ).length;
    if (named === 0) {
      log.warn(
        `the tasks sync for ${accountId} named none of ${taskEvents.length} task event(s); leaving the cached state alone`,
      );
      return;
    }

    // A sync that answered is Google's whole answer, so it settles every task event
    // rather than only the ones it names. A task the sync omits is one Tasks does not
    // hold as complete; carrying the cached tick forward instead is what left a task
    // reopened in the browser greyed out in the popover for good.
    const now = Date.now();
    for (const event of taskEvents) {
      const baseId = event.id.split('_')[0];
      const task = tasks.get(event.id) ?? tasks.get(baseId) ?? tasksById.get(event.id);
      const completed = task?.completed ?? false;

      const key = `${accountId}:${event.id}`;
      const protectedUntil = this.recentCompletions.get(key);
      if (protectedUntil !== undefined) {
        if (completed === event.isCompleted || protectedUntil <= now) {
          this.recentCompletions.delete(key);
        } else {
          // Google has not caught up with the click yet. Leaving the user's own tick
          // alone for the moment beats flickering it back and correcting it five
          // minutes later.
          continue;
        }
      }

      event.isCompleted = completed;
      event.completedAt = task?.completedAt ?? null;
    }
  }

  /**
   * Records that a fetched range's calendar days are loaded, as of now.
   *
   * Day granularity rather than a range list: the window's trailing edge rolls
   * forward every poll, so a range merged across polls would keep inheriting
   * the newest timestamp and never age. A day that rolls out simply stops being
   * re-recorded and ages from the last poll that covered it.
   */
  public markRangeLoaded(accountId: string, range: TimeRange): void {
    let days = this.loadedDays.get(accountId);
    if (!days) {
      days = new Map();
      this.loadedDays.set(accountId, days);
    }
    const now = Date.now();
    const startMs = range.start.getTime();
    const endMs = range.end.getTime();
    const day = new Date(range.start);
    day.setHours(0, 0, 0, 0);
    while (day.getTime() <= endMs) {
      const next = new Date(day.getTime());
      next.setDate(next.getDate() + 1);
      // The fetched span, clamped to this local day, so a partial read is recorded as
      // partial and the rest of the day is fetched when a later request needs it.
      const from = Math.max(day.getTime(), startMs);
      const to = Math.min(next.getTime() - 1, endMs);
      if (from <= to) {
        const key = this.dayKey(day);
        const existing = days.get(key);
        if (existing) {
          existing.from = Math.min(existing.from, from);
          existing.to = Math.max(existing.to, to);
          existing.at = now;
        } else {
          days.set(key, { at: now, from, to });
        }
      }
      day.setDate(day.getDate() + 1);
    }
  }

  /**
   * Drops everything held for an account, as removing an account does.
   */
  public forgetAccount(accountId: string): void {
    this.cachedEvents.delete(accountId);
    this.loadedDays.delete(accountId);
    for (const key of [...this.recentCompletions.keys()]) {
      if (key.startsWith(`${accountId}:`)) this.recentCompletions.delete(key);
    }
  }

  /**
   * Drops every account not in `live`, returning whether any cached events or loaded days
   * went with them. Recent completions are swept but are not persisted, so they do not
   * count as a drop.
   */
  public retainAccounts(live: ReadonlySet<string>): boolean {
    let dropped = false;
    for (const accountId of [...this.cachedEvents.keys()]) {
      if (live.has(accountId)) continue;
      this.cachedEvents.delete(accountId);
      this.loadedDays.delete(accountId);
      dropped = true;
    }
    for (const accountId of [...this.loadedDays.keys()]) {
      if (!live.has(accountId)) this.loadedDays.delete(accountId);
    }
    for (const key of [...this.recentCompletions.keys()]) {
      const accountId = key.slice(0, key.indexOf(':'));
      if (!live.has(accountId)) this.recentCompletions.delete(key);
    }
    return dropped;
  }

  /**
   * Whether a loaded day still covers this event, so it is safe to keep.
   *
   * Judged on the event's instants, all-day and timed alike: the ledger records the ranges a
   * fetch read, so a day answers "was this range fetched" and not "which date is this event
   * on". An all-day event's date is a UTC date, but reading its ends through it would ask the
   * ledger about a day past the edge of what was fetched and drop an event the fetch did read.
   */
  private isCoveredByLoadedDay(accountId: string, event: NormalizedCalendarEvent): boolean {
    const days = this.loadedDays.get(accountId);
    // An account that has never been read has nothing to judge against, so its
    // cache is left alone rather than emptied.
    if (!days || days.size === 0) return true;
    const from = this.dayKey(event.startTime);
    const to = this.dayKey(event.endTime);
    // A year-long event is not worth walking day by day; the ends decide.
    if (to - from > 366) return days.has(from) || days.has(to);
    for (let day = from; day <= to; day++) {
      if (days.has(day)) return true;
    }
    return false;
  }

  /**
   * Drops cached events whose calendar days are no longer loaded.
   *
   * The days it judges against are only ever ones a fetch recorded, so it
   * never claims anything about dates that were never read; the worst a drop
   * costs is a re-fetch if the user pages back, which is what an unloaded month
   * already costs. Bounds a cache that otherwise grows with every month visited
   * and every day the window rolls past.
   */
  public pruneEventCache(): void {
    const now = Date.now();
    const retentionMs = LOADED_RETENTION_DAYS * MS_PER_DAY;
    for (const [accountId, days] of this.loadedDays) {
      for (const [day, loaded] of days) {
        if (now - loaded.at > retentionMs) days.delete(day);
      }
      const events = this.cachedEvents.get(accountId);
      if (!events) continue;
      const kept = events.filter((event) => this.isCoveredByLoadedDay(accountId, event));
      if (kept.length === events.length) continue;
      this.cachedEvents.set(accountId, kept);
      log.info(
        `Dropped ${events.length - kept.length} cached event(s) outside the loaded retention window for ${accountId}`,
      );
    }
  }

  public persistEventCache(): void {
    try {
      const now = Date.now();
      const from = now - CACHED_DAYS_PAST * 86_400_000;
      const to = now + CACHED_DAYS_AHEAD * 86_400_000;

      const events: Record<string, PersistedEvent[]> = {};
      let total = 0;
      for (const [accountId, cached] of this.cachedEvents) {
        const window = cached
          .filter((e) => e.endTime.getTime() >= from && e.startTime.getTime() <= to)
          .map((e) => ({
            ...e,
            created: e.created ? e.created.getTime() : null,
            updated: e.updated ? e.updated.getTime() : null,
            startTime: e.startTime.getTime(),
            endTime: e.endTime.getTime(),
            completedAt:
              e.completedAt instanceof Date
                ? e.completedAt.getTime()
                : (e.completedAt ?? undefined),
          }));
        if (window.length === 0) continue;
        events[accountId] = window;
        total += window.length;
      }

      fs.mkdirSync(path.dirname(this.cachePath()), { recursive: true });
      writeSecretFile(this.cachePath(), { events } satisfies PersistedEventCache);
      log.info(`Wrote ${total} event(s) to the cache`);
    } catch (err) {
      // The cache is an optimisation for the next launch, not something this one needs.
      log.warn('could not persist the event cache:', err);
    }
  }

  /**
   * The last good read, so an outage does not start from nothing.
   *
   * A separate file from `alert-state.json` deliberately. That one is rewritten every
   * time a banner fires, and it is a few hundred keys; this one is written once a poll
   * and is three orders of magnitude bigger. Sharing a file would put a megabyte of
   * events on the path an alert takes.
   *
   * Alerts are re-armed from it on the next `schedule`, and the already-notified set
   * stops a restart replaying the morning's meetings, so seeding the cache cannot
   * resurrect an alert that has already fired.
   */
  private loadEventCache(): {
    cache: Map<string, NormalizedCalendarEvent[]>;
    pruned: boolean;
  } {
    const cache = new Map<string, NormalizedCalendarEvent[]>();
    let pruned = false;
    try {
      const parsed = readSecretFile<Partial<PersistedEventCache>>(this.cachePath()) ?? {};
      const live = new Set(this.getAccounts().map((a) => a.id));
      let total = 0;
      for (const [accountId, events] of Object.entries(parsed.events ?? {})) {
        if (!live.has(accountId)) {
          pruned = true;
          continue;
        }
        if (!Array.isArray(events)) continue;
        const revived = events
          .map((e) => this.reviveEvent(e))
          .filter((e): e is NormalizedCalendarEvent => e !== null);
        if (revived.length === 0) continue;
        cache.set(accountId, revived);
        total += revived.length;
      }
      if (total > 0) log.info(`Seeded ${total} event(s) from the last good read`);
      if (pruned) {
        log.info('Pruned unconfigured accounts from startup event cache');
      }
    } catch (err) {
      // A cache that will not read is discarded rather than repaired: it is an
      // optimisation for this launch, and the next poll refills it.
      log.warn('could not read the event cache; the next poll refills it:', err);
    }
    return { cache, pruned };
  }

  /**
   * Turns a stored event back into one the scheduler can use.
   *
   * Returns null rather than an event with a `NaN` time. A banner at the wrong hour is
   * worse than a missing one, and a file hand-edited or half-written is exactly where an
   * unusable timestamp comes from.
   */
  private reviveEvent(stored: PersistedEvent): NormalizedCalendarEvent | null {
    const startTime = new Date(stored.startTime);
    const endTime = new Date(stored.endTime);
    if (Number.isNaN(startTime.getTime()) || Number.isNaN(endTime.getTime())) return null;

    const { completedAt: storedCompletedAt, ...rest } = stored;
    let completedAt: Date | null | undefined;
    if (storedCompletedAt !== undefined) {
      completedAt = storedCompletedAt === null ? null : new Date(storedCompletedAt);
    }

    return {
      ...rest,
      created: stored.created === null ? null : new Date(stored.created),
      updated: stored.updated === null ? null : new Date(stored.updated),
      startTime,
      endTime,
      ...(completedAt !== undefined ? { completedAt } : {}),
    };
  }

  /**
   * The calendar day a moment falls on, keyed the way `loadedDays` stores days.
   *
   * Local midnight rather than a UTC division of the timestamp: the poll window begins
   * and ends at local midnight, so a UTC day would straddle two calendar days and let a
   * request be answered from a day that was only partly read. The result is rounded
   * because a DST boundary moves midnight by an hour either way.
   */
  private dayKey(date: Date): number {
    const local = new Date(date.getTime());
    local.setHours(0, 0, 0, 0);
    return Math.round(local.getTime() / MS_PER_DAY);
  }
}

function defaultEventCachePath(): string {
  const userData =
    typeof app?.getPath === 'function' ? app.getPath('userData') : '/tmp/magical-alerts';
  return path.join(userData, 'event-cache.json');
}
