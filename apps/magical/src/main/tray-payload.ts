import type { AccountId } from '@magic-apps/core';
import type { CalendarAccount } from './owners/accounts/accounts.js';
import type { SourceHealth } from './owners/calendar/calendar-poller.js';
import type { EventsByAccount } from './owners/calendar/calendar-cache.js';
import type { MagicalSettings } from './owners/settings/settings-store.js';
import {
  buildSerializedCalendars,
  canonicaliseCalendarId,
  friendlyCalendarName,
  hiddenKey,
  type SerializedTrayCalendar,
} from '../lib/calendars.js';
import { buildEventLink } from './event-links.js';
import { uiString } from '../lib/strings.js';

/**
 * How far past and ahead to include in the menu bar tray popover by default.
 *
 * Keeps the popover payload lean (~200 events instead of ~2,400) while covering the
 * visible month grid and immediate agenda. Paging or scrolling near the end widens
 * the window via `tray.ensureRange`.
 */
export const TRAY_WINDOW_DAYS_PAST = 30;
export const TRAY_WINDOW_DAYS_AHEAD = 60;

export interface SerializedTrayEvent {
  id: string;
  accountId: AccountId;
  /**
   * Every calendar of the account's that holds this event, canonicalised.
   *
   * The popover filters on all of them, because it keeps its own live set of hidden
   * calendars and the user's last toggle has not reached this process yet. It hides the
   * event only when every one of these is hidden.
   */
  calendarIds: string[];
  /** The calendar the event is drawn as: the first of `calendarIds` still on screen. */
  calendarName?: string;
  summary: string;
  startTime: number;
  endTime: number;
  isAllDay: boolean;
  /** What kind of entry this is, so a surface can draw a birthday or a task as one. */
  eventType: number;
  isCompleted?: boolean;
  colorHex: string;
  conferenceUrl?: string;
  location?: string;
  myResponseStatus: number;
  organizerEmail?: string;
  webUrl?: string;
  /** `magical://` link to the event, or to its day when it carries no `eid`. */
  deepLink?: string;
}

export interface SerializedTrayAccount {
  id: AccountId;
  name: string;
  color: string;
  email: string;
  unreadCount: number;
  needsAuth: boolean;
}

export interface SerializedTrayPayload {
  accounts: SerializedTrayAccount[];
  calendars: SerializedTrayCalendar[];
  events: SerializedTrayEvent[];
  activeAccountId?: AccountId;
  isCalendarCollapsed: boolean;
  isOffline: boolean;
  isRestricted: boolean;
  lastSyncedAt?: number;
  menuBarDisplayMode: MagicalSettings['menuBarDisplayMode'];
  showMenuBarAccountColor: boolean;
  hiddenCalendars: { accountId: AccountId; calendarId: string }[];
  hiddenCalendarsRevision: number;
  showCompletedTasks: boolean;
  showDeclinedEvents: boolean;
  /**
   * Whether a Focus filter is holding anything back, and what it silences.
   *
   * The popover draws the agenda in Swift, so it cannot read the filter itself; the set is
   * resolved once and sent, the same as it is for the widget snapshot.
   * Absent means no filter, which is also what a `tray.update` carrying only a filter
   * toggle leaves it as.
   */
  isFocusActive?: boolean;
  silencedCalendars?: { accountId: AccountId; calendarId: string }[];
}

export interface BuildTrayPayloadInput {
  accounts: CalendarAccount[];
  events: EventsByAccount;
  health: Map<string, SourceHealth>;
  lastSyncedAt: Map<string, number>;
  visibleRangeStartMs: number | null;
  visibleRangeEndMs: number | null;
  now: number;
  pendingByAccount: Map<string, number>;
  getActiveAccountId: () => AccountId | undefined;
  settings: Pick<
    MagicalSettings,
    | 'isCalendarCollapsed'
    | 'menuBarDisplayMode'
    | 'showMenuBarAccountColor'
    | 'hiddenCalendars'
    | 'hiddenCalendarsRevision'
    | 'showCompletedTasks'
    | 'showDeclinedEvents'
  >;
}

export function buildTrayPayload(input: BuildTrayPayloadInput): SerializedTrayPayload {
  const {
    accounts: cachedAccounts,
    events: cachedEvents,
    health,
    lastSyncedAt,
    visibleRangeStartMs,
    visibleRangeEndMs,
    now,
    pendingByAccount,
    getActiveAccountId,
    settings,
  } = input;

  const hiddenCalendars = (settings.hiddenCalendars ?? []).map((c) => ({
    accountId: c.accountId,
    calendarId: canonicaliseCalendarId(c.calendarId),
  }));
  const hidden = new Set(hiddenCalendars.map((c) => hiddenKey(c.accountId, c.calendarId)));
  const accountColorMap = new Map(cachedAccounts.map((a) => [a.id, a.color]));

  // ── 1. Build calendar list ──────────────────────────────────────────────
  // Must happen before events so we can resolve per-event calendar colours.
  const {
    calendars: serializedCalendars,
    calendarColorMap,
    calendarNameMap,
  } = buildSerializedCalendars(cachedAccounts, cachedEvents);

  // ── 2. Build event list ─────────────────────────────────────────────────
  const serializedEvents: SerializedTrayEvent[] = [];
  const defaultPastMs = TRAY_WINDOW_DAYS_PAST * 24 * 60 * 60 * 1000;
  const defaultAheadMs = TRAY_WINDOW_DAYS_AHEAD * 24 * 60 * 60 * 1000;
  const windowStart =
    visibleRangeStartMs !== null
      ? Math.min(visibleRangeStartMs, now - defaultPastMs)
      : now - defaultPastMs;
  const windowEnd =
    visibleRangeEndMs !== null
      ? Math.max(visibleRangeEndMs, now + defaultAheadMs)
      : now + defaultAheadMs;

  for (const [accountId, events] of cachedEvents.entries()) {
    const account = cachedAccounts.find((a) => a.id === accountId);
    // No account, no calendar row. Every surface here decides what to show from the
    // calendar list, and an event whose account is gone has no row there to hide it by:
    // it would be drawn in the fallback colour and be impossible to filter out.
    // `CalendarService.syncPollers` drops the account's events; this is the guard for
    // the window between the account going and that prune running.
    if (!account) continue;
    const accountFallbackColor = accountColorMap.get(accountId) || '#039be5';
    const primaryEmail =
      account?.email ||
      (account?.calendarIds || []).find(
        (id) => id.includes('@') && !id.includes('@group.') && !id.includes('@import.'),
      ) ||
      accountId;

    // Google reports the account's own calendar as `primary`, as the account id or as
    // its address depending on which endpoint answered, and the filter is stored under
    // one of them.
    const canonicalise = (id: string): string => {
      const canonical = canonicaliseCalendarId(id);
      return canonical === primaryEmail || canonical === 'primary' || canonical === accountId
        ? primaryEmail
        : canonical;
    };

    for (const event of events) {
      const calendarIds = [...new Set(event.calendarIds.map(canonicalise))];

      // The calendar an event is drawn as: the first it is on that the user has not
      // hidden. An event on a hidden calendar and a visible one is still on screen, and
      // painting it in the hidden calendar's colour names a calendar the user has just
      // taken out of their day.
      const shownOn =
        calendarIds.find((id) => !hidden.has(hiddenKey(accountId, id))) ??
        calendarIds[0] ??
        primaryEmail;

      // An event's colour is its calendar's colour, resolved from the metadata the
      // account's own view carries. Google's `[81]` and `[82]` wire indices do not predict
      // the painted hex, so neither is read; only `event.colorHex` states a colour
      // outright, and it overrides the calendar's. Scoped to the account, because the
      // same calendar id (Birthdays) recurs in every account and a flat lookup would
      // paint this account's events in another account's colour.
      const colors = calendarColorMap.get(accountId);
      const names = calendarNameMap.get(accountId);
      const colorHex =
        event.colorHex ||
        colors?.get(shownOn) ||
        (shownOn === primaryEmail ? colors?.get('primary') : undefined) ||
        accountFallbackColor;

      const calendarName =
        names?.get(shownOn) || event.calendarName || friendlyCalendarName(shownOn);

      const myResponseStatus =
        event.myResponseStatus === 'notInvited' ? -1 : Number(event.myResponseStatus);

      const startTime = event.startTime.getTime();
      const endTime = event.endTime.getTime();
      // Discard NaN or corrupt epoch timestamps outside the 1900–2100 century span
      if (
        Number.isNaN(startTime) ||
        Number.isNaN(endTime) ||
        startTime < -2208988800000 ||
        endTime > 4102444800000
      ) {
        continue;
      }

      // Bounded to the tray's visible date window, avoiding serializing thousands of events
      // across the whole baseline poll window when only a few months are visible.
      if (endTime < windowStart || startTime > windowEnd) {
        continue;
      }

      serializedEvents.push({
        id: event.id,
        accountId,
        calendarIds: calendarIds.length > 0 ? calendarIds : [shownOn],
        calendarName,
        summary: event.summary || uiString('notification.noTitle'),
        startTime,
        endTime,
        isAllDay: event.isAllDay,
        eventType: event.eventType,
        isCompleted: event.isCompleted,
        colorHex,
        conferenceUrl: event.conferenceUrl,
        location: event.location,
        myResponseStatus,
        organizerEmail: event.organizerEmail,
        webUrl: event.webUrl,
        deepLink: buildEventLink(event, accountId),
      });
    }
  }

  serializedEvents.sort((a, b) => a.startTime - b.startTime);

  // ── 3. Build account list ───────────────────────────────────────────────
  const serializedAccounts: SerializedTrayAccount[] = cachedAccounts.map((a) => ({
    id: a.id,
    name: a.name,
    color: a.color,
    email: a.email || '',
    unreadCount: pendingByAccount.get(a.id) ?? 0,
    needsAuth: health.get(a.id) === 'signed-out',
  }));

  // No account at all is not offline; it is an app nobody has signed into yet, and the
  // popover says so already.
  //
  // Every account, not any: while one account still reads, its agenda is live, and a
  // band across the whole popover saying the network is gone would be false for the
  // half the user is looking at.
  const isOffline =
    cachedAccounts.length > 0 && cachedAccounts.every((a) => health.get(a.id) === 'offline');

  // The oldest successful read among accounts that have stopped reading, so the banner
  // names the worst case rather than an average nothing experienced. An account that is
  // reading normally is left out; one that has never read contributes nothing, because
  // there is no age to state and the sign-in or offline banner already covers it.
  const stalled = cachedAccounts.filter((a) => {
    const h = health.get(a.id);
    return h !== undefined && h !== 'ok';
  });
  const syncedAt = stalled
    .map((a) => lastSyncedAt.get(a.id))
    .filter((at): at is number => at !== undefined);
  const gotSyncedAt = syncedAt.length > 0 ? Math.min(...syncedAt) : undefined;

  const activeAccountId = getActiveAccountId();

  return {
    accounts: serializedAccounts,
    calendars: serializedCalendars,
    events: serializedEvents,
    activeAccountId,
    isCalendarCollapsed: Boolean(settings.isCalendarCollapsed),
    isOffline,
    // A tenant policy refusal is not the network and not a sign-in the user can
    // perform, so the popover draws it as its own band. Carried app-wide rather than
    // per account because the copy can say what happened without naming a tenant.
    isRestricted: cachedAccounts.some((a) => health.get(a.id) === 'restricted'),
    ...(gotSyncedAt !== undefined ? { lastSyncedAt: gotSyncedAt } : {}),
    menuBarDisplayMode: settings.menuBarDisplayMode,
    showMenuBarAccountColor: Boolean(settings.showMenuBarAccountColor),
    hiddenCalendars,
    hiddenCalendarsRevision: settings.hiddenCalendarsRevision ?? 0,
    showCompletedTasks: Boolean(settings.showCompletedTasks),
    showDeclinedEvents: Boolean(settings.showDeclinedEvents),
  };
}
