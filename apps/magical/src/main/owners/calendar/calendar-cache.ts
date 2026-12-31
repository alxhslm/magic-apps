import type { EventsByAccount, TimeRange } from '../../../lib/calendar-types.js';
export type { EventsByAccount, TimeRange } from '../../../lib/calendar-types.js';
import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { createLogger } from '@magic-apps/core/logger';
import { parseAccountId, readSecretFile, writeSecretFile, type AccountId } from '@magic-apps/core';
import { collapseWorkingLocations } from '../../../lib/working-locations.js';
import {
  EVENT_TYPE,
  TASK_CHIP_PREFIX,
  TASKS_CALENDAR_ID,
  type NormalizedCalendarEvent,
} from '../../../lib/calendar-decoder.js';
import {
  TasksRateLimitedError,
  TasksRefusedError,
  type TaskEntry,
  type TaskOccurrence,
  type TaskState,
} from '../../../lib/tasks-decoder.js';
import type { TasksPoller } from '../tasks/tasks-poller.js';
import type { CalendarAccount } from '../accounts/accounts.js';

const log = createLogger('CalendarCache');

/** How long a local completion survives a sync that has not caught up yet. */
const COMPLETION_GRACE_MS = 30 * 1000;

/** Default ledger-entry life when the caller does not tie it to a poll interval. */
const DEFAULT_LOADED_TTL_MS = 5 * 60 * 1000;

/** How far either side of now the event cache is written to disk. */
const CACHED_DAYS_PAST = 7;
const CACHED_DAYS_AHEAD = 60;

/** How long a loaded day keeps its cached events after the last fetch that read it. */
const LOADED_RETENTION_DAYS = 90;

/** One day, in the same units `loadedDays` keys on. */
const MS_PER_DAY = 86_400_000;

/** How long a task with a time of day is drawn for, the way Google draws one. */
const TASK_DURATION_MS = 60 * 60 * 1000;

/** One event as it survives a restart; dates are epoch milliseconds. */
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

interface LoadedDay {
  /** Last time a fetch covered the day; the retention sweep ages against it. */
  at: number;
  /** The part of the day covered, as epoch milliseconds. */
  from: number;
  to: number;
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
      id: occurrence.taskId,
      calendarIds: [TASKS_CALENDAR_ID],
      summary: occurrence.title,
      // No Calendar event id exists, so the chip is named by the Tasks id.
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
      // At the task's own time, not before it.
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
      id: task.taskId,
      calendarIds: [TASKS_CALENDAR_ID],
      summary: task.title,
      // No Calendar event exists, so the chip is named by the Tasks id.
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
      // At the task's own time, not before it.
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
  /** How long a loaded day is served before it is read again. */
  loadedTtlMs?: number;
}

/** Owns each account's event cache, loaded-day ledger and task completion settle. */
export class CalendarCache {
  private cachedEvents = new Map<AccountId, NormalizedCalendarEvent[]>();
  /** Loaded days per account, as epoch-day to coverage and last-read time. */
  private loadedDays = new Map<AccountId, Map<number, LoadedDay>>();
  /** Local completions to protect from a stale sync, keyed `<accountId>:<eventId>`. */
  private recentCompletions = new Map<string, number>();
  private readonly getAccounts: () => CalendarAccount[];
  private readonly cachePath: () => string;
  private readonly loadedTtlMs: number;

  constructor(options: CalendarCacheOptions) {
    this.getAccounts = options.getAccounts;
    this.cachePath = options.cachePath ?? defaultEventCachePath;
    this.loadedTtlMs = options.loadedTtlMs ?? DEFAULT_LOADED_TTL_MS;
    const loaded = this.loadEventCache();
    this.cachedEvents = loaded.cache;
    if (loaded.pruned) this.persistEventCache();
  }

  /** A fresh map and arrays; event objects are shared and read-only by convention. */
  public snapshot(): EventsByAccount {
    const snapshot = new Map<AccountId, readonly NormalizedCalendarEvent[]>();
    for (const [accountId, events] of this.cachedEvents) snapshot.set(accountId, [...events]);
    return snapshot;
  }

  public eventsFor(accountId: AccountId): readonly NormalizedCalendarEvent[] {
    return this.cachedEvents.get(accountId) ?? [];
  }

  public findEvent(accountId: AccountId, eventId: string): NormalizedCalendarEvent | undefined {
    return this.cachedEvents.get(accountId)?.find((e) => e.id === eventId);
  }

  /** Takes one event out of the cache, as an optimistic delete does. */
  public removeEvent(accountId: AccountId, eventId: string): void {
    const calendarEvents = this.cachedEvents.get(accountId) ?? [];
    this.cachedEvents.set(
      accountId,
      calendarEvents.filter((e) => e.id !== eventId),
    );
  }

  /** Holds a local completion until the next sync that answers. */
  public applyLocalCompletion(
    accountId: AccountId,
    event: NormalizedCalendarEvent,
    completed: boolean,
  ): void {
    event.isCompleted = completed;
    event.completedAt = completed ? new Date() : null;
    this.recentCompletions.set(`${accountId}:${event.id}`, Date.now() + COMPLETION_GRACE_MS);
  }

  /**
   * The parts of the given ranges each account still has to read, keyed by account.
   * Per account because a read is authoritative only over the range it covered.
   */
  public missingRangesFor(
    accountIds: Iterable<AccountId>,
    beyond: TimeRange[],
  ): Map<AccountId, TimeRange[]> {
    const missing = new Map<AccountId, TimeRange[]>();
    if (beyond.length === 0) return missing;
    for (const accountId of accountIds) {
      const gaps = beyond.flatMap((piece) => this.subtractLoadedDays(accountId, piece));
      if (gaps.length > 0) missing.set(accountId, gaps);
    }
    return missing;
  }

  /** Cuts the days an account has already loaded out of one range, returning the gaps. */
  private subtractLoadedDays(accountId: AccountId, range: TimeRange): TimeRange[] {
    const days = this.loadedDays.get(accountId);
    // No ledger means nothing has been read this launch, so all of it is missing.
    if (!days || days.size === 0) return [range];

    const now = Date.now();
    const gaps: TimeRange[] = [];
    const endMs = range.end.getTime();
    let cursor = range.start.getTime();
    const day = new Date(range.start);
    day.setHours(0, 0, 0, 0);
    while (cursor <= endMs && day.getTime() <= endMs) {
      const covered = days.get(this.dayKey(day));
      // Only an unexpired entry covers the day; an older one is read again.
      if (covered && now - covered.at <= this.loadedTtlMs) {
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
   * The range is authoritative: entries overlapping it come from the fresh result, and
   * everything outside it is kept.
   */
  public foldIntoCache(
    accountId: AccountId,
    range: TimeRange,
    fetched: NormalizedCalendarEvent[],
  ): NormalizedCalendarEvent[] {
    const byId = new Map<string, NormalizedCalendarEvent>();
    for (const e of this.cachedEvents.get(accountId) ?? []) {
      if (e.endTime >= range.start && e.startTime <= range.end) continue;
      byId.set(e.id, e);
    }
    for (const e of fetched) byId.set(e.id, e);
    // Collapse over the merged list; the entry a one-off replaces may come from the cache.
    const merged = collapseWorkingLocations(
      [...byId.values()].sort((a, b) => a.startTime.getTime() - b.startTime.getTime()),
    );
    this.cachedEvents.set(accountId, merged);
    return merged;
  }

  /**
   * Settles task completion for a fetched range and appends recurring and unbound task
   * events to `events`, which the caller folds into the cache.
   */
  public async syncTasksCompletion(
    accountId: AccountId,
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
      // The cached state stands. Refusals and rate limits are already logged by the poller.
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

    // An answer naming none of the tasks is a failed decode; leave every tick alone.
    const named = taskEvents.filter(
      (e) => tasks.has(e.id) || tasks.has(e.id.split('_')[0]) || tasksById.has(e.id),
    ).length;
    if (named === 0) {
      log.warn(
        `the tasks sync for ${accountId} named none of ${taskEvents.length} task event(s); leaving the cached state alone`,
      );
      return;
    }

    // A sync that answered settles every task; an omitted task is not complete in Tasks.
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
          // Google has not caught up with the click yet; keep the user's tick.
          continue;
        }
      }

      event.isCompleted = completed;
      event.completedAt = task?.completedAt ?? null;
    }
  }

  /** Records that a fetched range's calendar days are loaded, as of now. */
  public markRangeLoaded(accountId: AccountId, range: TimeRange): void {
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
      // Clamp to this local day so a partial read leaves the rest to be fetched again.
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
  public forgetAccount(accountId: AccountId): void {
    this.cachedEvents.delete(accountId);
    this.loadedDays.delete(accountId);
    for (const key of [...this.recentCompletions.keys()]) {
      if (key.startsWith(`${accountId}:`)) this.recentCompletions.delete(key);
    }
  }

  /**
   * Drops accounts not in `live`, returning whether any cached events or loaded days went.
   * Recent completions are swept but not counted because they are not persisted.
   */
  public retainAccounts(live: ReadonlySet<AccountId>): boolean {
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
    let invalidCompletions = 0;
    for (const key of [...this.recentCompletions.keys()]) {
      const rawId = key.slice(0, key.indexOf(':'));
      const accountId = parseAccountId(rawId);
      if (!accountId) {
        invalidCompletions += 1;
        this.recentCompletions.delete(key);
      } else if (!live.has(accountId)) {
        this.recentCompletions.delete(key);
      }
    }
    if (invalidCompletions > 0) {
      log.warn(`Dropped ${invalidCompletions} cached completion key(s) with no valid account id`);
    }
    return dropped;
  }

  /** Whether a loaded day covers this event; judged on its instants, not its UTC date. */
  private isCoveredByLoadedDay(accountId: AccountId, event: NormalizedCalendarEvent): boolean {
    const days = this.loadedDays.get(accountId);
    // An account never read has nothing to judge against, so its cache is left alone.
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

  /** Drops cached events whose calendar days are no longer loaded. */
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

  /** Loads the last good read, so an outage does not start from nothing. */
  private loadEventCache(): {
    cache: Map<AccountId, NormalizedCalendarEvent[]>;
    pruned: boolean;
  } {
    const cache = new Map<AccountId, NormalizedCalendarEvent[]>();
    let pruned = false;
    try {
      const parsed = readSecretFile<Partial<PersistedEventCache>>(this.cachePath()) ?? {};
      const live = new Set(this.getAccounts().map((a) => a.id));
      let total = 0;
      let invalid = 0;
      for (const [rawId, events] of Object.entries(parsed.events ?? {})) {
        const accountId = parseAccountId(rawId);
        if (!accountId) {
          invalid += 1;
          pruned = true;
          continue;
        }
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
      if (invalid > 0) {
        log.warn(`Dropped ${invalid} cached account event list(s) with no valid account id`);
      }
      if (pruned) {
        log.info('Pruned unconfigured accounts from startup event cache');
      }
    } catch (err) {
      // Discard an unreadable cache; the next poll refills it.
      log.warn('could not read the event cache; the next poll refills it:', err);
    }
    return { cache, pruned };
  }

  /** Turns a stored event back into one the scheduler can use, or null for an unusable time. */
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
   * The local calendar day a moment falls on, keyed in days and rounded for DST. Local
   * midnight matches the poll window's day boundaries.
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
