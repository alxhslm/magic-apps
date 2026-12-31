import type { AccountId } from '@magic-apps/core';

/**
 * Shared calendar shapes.
 *
 * These live in lib because both main-process owners and the preload read them. Moving
 * them here keeps the dependency pointing out of lib rather than back into main.
 */

export interface CalendarMeta {
  id: string;
  name: string;
  color: string;
  /**
   * The notifications this calendar applies to an event that sets none of its own, in
   * minutes before the start.
   *
   * Absent until the account's view has been served a full sync, which is the only place
   * this is stated; see `calendar-list.ts`.
   */
  defaultReminderMinutes?: number[];
}

export interface CalendarAccount {
  id: AccountId;
  name: string;
  partition: string;
  /** Dot colour in the drawer and, later, the toolbar's account switcher. */
  color: string;
  email?: string;
  /**
   * Calendars this account owns, as observed from its own Google Calendar view.
   *
   * Persisted because the range endpoint will not infer them from the session, and the
   * account's view has to be loaded to learn them — without this the poller could not
   * run until the user next opened the account. Order carries no meaning; see
   * `calendar-identity.ts`.
   */
  calendarIds?: string[];
  /**
   * Discovered calendar metadata (authentic names, colors, and visibility flags)
   * extracted from Google Calendar.
   */
  calendars?: CalendarMeta[];
  /** Obfuscated Gaia ID learned from the account's Google Calendar view. */
  gaiaId?: string;
  /**
   * Google's public browser API key, learned from the account's Calendar view and used on
   * the Tasks sync. Not a Magic Apps secret; see `docs/magical/google-tasks.md`.
   */
  apiKey?: string;
  /** Chromium profile directory, or `_auto` to match by the account's email address. */
  browserProfile?: string;
}

export interface EventAttendee {
  email: string;
  /** `0` no response, `1` declined, `2` tentative, `3` accepted. */
  responseStatus: number;
  /** True on the row of whoever owns the calendar this copy came under; see `ATTENDEE`. */
  ownsThisCalendar: boolean;
}

/** What a source knows about an event's reminder overrides. */
export type Reminders = number[] | 'none' | 'unknown';

export interface NormalizedCalendarEvent {
  id: string;
  /**
   * Every calendar of the user's that holds this event, in the order the blocks arrived.
   *
   * A consumer needing a single calendar, for a colour or a name, takes the first the
   * user has not hidden. A filter drops the event only when it hides every one of these.
   */
  calendarIds: string[];
  /**
   * The name of the calendar the event lives on, where the wire gave it.
   *
   * Only set from the copy whose block is that calendar; see `parseEventTuple`. It says
   * nothing about the other calendars holding the event, so a consumer looking up a name
   * by calendar id prefers its own table and falls back to this.
   */
  calendarName?: string;
  summary: string;
  webUrl: string;
  /** Null when absent rather than defaulted to now, which would read as a fresh event. */
  created: Date | null;
  updated: Date | null;
  startTime: Date;
  endTime: Date;
  isAllDay: boolean;
  timezone?: string;
  organizerEmail?: string;
  /** Empty when the event has no guests; the wire carries them on ~45% of events. */
  attendees: EventAttendee[];
  /**
   * What kind of entry this is; see `EVENT_TYPE`.
   *
   * Carried rather than inferred from `calendarIds`, which only separates the two kinds
   * that get re-filed. An out-of-office block, a working-location entry and a flight
   * pulled out of Gmail all sit on the account's own calendar and are ordinary events by
   * every other measure.
   */
  eventType: number;
  /**
   * The colour the event itself carries, when it overrides its calendar's.
   *
   * Absent on an event that takes its calendar's colour, which is almost all of them.
   */
  colorHex?: string;
  recurrenceRule?: string;
  /** Exclusion dates (RFC 5545 EXDATE) associated with a recurring series master. */
  recurrenceExceptions?: string[];
  /**
   * The series' occurrence starts, as the wire lists them; see `parseOccurrenceStarts`.
   *
   * Present on a recurring series and on each of its `_R` anchors. This is the schedule the
   * client itself renders from, and the only source of occurrence slots for a series whose
   * master record a "this and following" split has removed.
   */
  occurrenceStarts?: Date[];
  /** True when the event or occurrence was deleted / tombstoned on the wire. */
  isCancelled?: boolean;
  /** Shared by every occurrence of a series. */
  seriesId?: string;
  /**
   * Identifies one occurrence: `<seriesId>_R<YYYYMMDDTHHMMSS>`.
   *
   * Set only on an occurrence this app expanded from a rule. An occurrence the wire
   * returned carries its identity in `id` instead: normally
   * `<seriesId>_<YYYYMMDDTHHMMSS>Z`, but on an edited series' anchor date Google sends one
   * copy whose `id` is this same `_R` spelling. It is never taken from `IDX.seriesAnchor`,
   * which every occurrence of a series shares.
   */
  instanceId?: string;
  uid?: string;
  /**
   * The account holder's own response, read from the attendee list.
   *
   * `'notInvited'` when the user is not an attendee — a personal event, or someone
   * else's meeting on a calendar they can see. That is distinct from "invited and not
   * answered", and conflating the two would badge every event on a shared calendar.
   */
  myResponseStatus: number | 'notInvited';
  location?: string;
  /** HTML. */
  description?: string;
  conferenceUrl?: string;
  reminders: Reminders;
  syncVersion?: string;
  /**
   * True on a task built from the Tasks sync rather than decoded from the calendar wire.
   *
   * An occurrence of a recurring task reaches the app only that way: nothing in the
   * range prefetch corresponds to it, so nothing can be matched against it either.
   */
  fromTasksSync?: boolean;
  /**
   * What Google's grid calls this event's chip, where `webUrl` does not say.
   *
   * An occurrence of a recurring task has no `webUrl` to read an `eid` out of, but the
   * grid still draws a chip for it and names it `tasks_<taskId>`. Measured against a
   * live account: the occurrence the sync called `mockTaskId0000000001` is the chip
   * `[data-eventid="tasks_mockTaskId0000000001"]`.
   */
  chipEid?: string;
  /** Whether a task is complete. Always undefined on non-task events. */
  isCompleted?: boolean;
  /** Timestamp when the task was completed. */
  completedAt?: Date | null;
}

export interface TimeRange {
  start: Date;
  end: Date;
}

export type EventsByAccount = ReadonlyMap<AccountId, readonly NormalizedCalendarEvent[]>;

/**
 * How a source's last read went.
 *
 * `offline` and `unreadable` are separate because they call for opposite messages.
 * Offline means the request never reached Google, so the calendar is fine and the last
 * good read still describes it. Unreadable means Google answered and the answer could
 * not be used, which is the app being broken. Collapsing the two would tell a user on a
 * train that Magical cannot read their calendar.
 */
export type SourceHealth = 'ok' | 'stale' | 'signed-out' | 'restricted' | 'offline' | 'unreadable';
