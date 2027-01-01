import {
  findAccountByIdOrEmail,
  parseAccountId,
  googleCalendarEventLink,
  googleSchemeDeepLink,
  shortCalendarId,
  type DeepLinkFailureKeys,
  type AccountId,
} from '@magic-apps/core';
import { allDayLocalDate } from './all-day.js';
import type { NormalizedCalendarEvent } from './calendar-decoder.js';
import { type CalendarView, calendarViewFromLink } from './calendar-routes.js';
import { createLogger, redactUrl } from '@magic-apps/core/logger';

const log = createLogger('EventLinks');

/**
 * `magical://` links pointing at an event, and the resolution back to a Google Calendar URL. One
 * form carries Google's `eid`, the other only a date, so an unresolvable `eid` still opens on the
 * right day. See `docs/magical/notifications.md#deep-links`.
 */

export const MAGICAL_PROTOCOL = 'magical';

/**
 * The wording of the dialog a link earns when it named an event that would not open. It lives here
 * so the catalogue test reaches it without booting the app.
 */
export const DEEP_LINK_FAILURE_KEYS: DeepLinkFailureKeys = {
  title: 'dialog.deepLinkFailed.title',
  message: 'dialog.deepLinkFailed.eventMessage',
  detail: 'dialog.deepLinkFailed.eventDetail',
  dismiss: 'dialog.ok',
};

/** Google Calendar's own scheme, which a shared link carries. */
export const GOOGLE_CALENDAR_PROTOCOL = 'googlecalendar';

/**
 * An incoming link as the `magical://` link that opens the same thing. A `googlecalendar://` one is
 * converted to our route; anything else passes through.
 */
export function incomingLink(rawUrl: string): string {
  const mapped = googleSchemeDeepLink(rawUrl);
  if (mapped?.scheme === MAGICAL_PROTOCOL) return mapped.deepLink;
  if (!mapped && rawUrl.toLowerCase().startsWith(`${GOOGLE_CALENDAR_PROTOCOL}://`)) {
    log.warn(`Dropping a googlecalendar link with no matching route: ${redactUrl(rawUrl)}`);
  }
  return rawUrl;
}

/** Whether an argv entry is a link this app answers, on any of its schemes. */
export function isIncomingLinkArg(arg: string): boolean {
  return new RegExp(
    `^(?:${MAGICAL_PROTOCOL}|${GOOGLE_CALENDAR_PROTOCOL}|webcal|ical)://`,
    'i',
  ).test(arg);
}

/**
 * What a link asks to be done with the event it names. `reveal` looks at something; the rest are
 * triage, answered in the account's own view.
 */
export type EventLinkAction = 'reveal' | 'yes' | 'no' | 'maybe' | 'delete' | 'edit';

const EVENT_LINK_ACTIONS: ReadonlySet<string> = new Set([
  'reveal',
  'yes',
  'no',
  'maybe',
  'delete',
  'edit',
]);

/** The `popout` parameter; an unrecognised value falls back rather than failing the link. */
export function parsePopout(
  raw: string | null,
  fallback: boolean,
): { value: boolean; recognised: boolean } {
  if (raw === null) return { value: fallback, recognised: true };
  if (raw === '1') return { value: true, recognised: true };
  if (raw === '0') return { value: false, recognised: true };
  return { value: fallback, recognised: false };
}

/**
 * Where a `magical://create` link puts its editor: a window by default, since a link asks for an
 * event to be written; `popout=0` asks for the account view instead.
 */
export function createPopoutDefault(raw: string | null): boolean {
  return parsePopout(raw, true).value;
}

export interface EventLinkTarget {
  accountId?: AccountId;
  action: EventLinkAction;
  /** Google's opaque event id, base64url of `<eventId> <calendarId>`. */
  eid?: string;
  /** The account the link was made in, base64url of its address; trusted only to choose among
   * accounts holding the calendar. */
  ctok?: string;
  /** The day to open, carried by both forms: an `eid` names an event but not where it sits. */
  date?: Date;
  /** The calendar view the link named; `googlecalendar://r/week/2026/11/5` opens that week. */
  view?: CalendarView;
  /** Whether an edit link asked for the editor in a window of its own. */
  popout?: boolean;
  popoutRecognised?: boolean;
}

/**
 * Pulls the `eid` out of an event's web URL. Read rather than constructed, because the calendar id
 * Google encodes is not always the one on the event tuple.
 */
export function extractEid(event: NormalizedCalendarEvent): string | undefined {
  // An occurrence of a recurring task is named by the grid rather than by a link.
  if (event.chipEid) return event.chipEid;
  if (!event.webUrl) return undefined;
  try {
    // The raw query, not `searchParams`, which decodes `+` as a space. A mangled eid opens the
    // wrong thing rather than failing.
    const query = new URL(event.webUrl).search;
    const match = /[?&]eid=([^&]*)/.exec(query);
    return match ? decodeURIComponent(match[1]) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The two halves an `eid` is built from: base64url of `"<eventId> <calendarId>"`, and a calendar id
 * never contains a space, so the first one separates them.
 */
export function decodeEid(eid: string): { eventId: string; calendarId: string } | undefined {
  let decoded: string;
  try {
    decoded = Buffer.from(eid, 'base64url').toString('utf8');
  } catch {
    return undefined;
  }

  const gap = decoded.indexOf(' ');
  if (gap < 0) return undefined;
  return { eventId: decoded.slice(0, gap), calendarId: decoded.slice(gap + 1) };
}

/**
 * The event id inside an `eid`, for a log line.
 *
 * Only the event id is safe to print: an eid also carries the calendar id, which on a
 * primary calendar is the account's own address.
 */
export function decodedEventId(eid: string | undefined): string {
  return (eid && decodeEid(eid)?.eventId) || 'unresolved';
}

/**
 * Whether an `eid` is one Google could have produced. Every calendar id Google issues is an
 * address, so a link whose second half is not one names no event.
 *
 * Any page can launch a custom scheme, so without this `eid=aGVsbG8gd29ybGQ` raises a dialog. The
 * charset check also stops a newline in a decoded id forging a log line.
 */
export function isWellFormedEid(eid: string): boolean {
  const parts = decodeEid(eid);
  if (!parts) return false;
  if (!/^[A-Za-z0-9_-]+$/.test(parts.eventId)) return false;
  return /^[^\s@]+@[^\s@]+$/.test(parts.calendarId);
}

/** An account, and the calendars it owns, as an `eid` names them. */
type EidAccount = {
  id: AccountId;
  email?: string;
  calendarIds?: string[];
  calendars?: { id: string }[];
};

/** Every id an account answers to. */
function idsOf(account: EidAccount): string[] {
  return [
    ...(account.email ? [account.email] : []),
    ...(account.calendarIds ?? []),
    ...(account.calendars ?? []).map((calendar) => calendar.id),
  ];
}

/** The address a `ctok` names: base64url of the account's address, with or without padding. */
function decodeCtok(ctok: string): string | undefined {
  return Buffer.from(ctok, 'base64url').toString('utf8').trim() || undefined;
}

/**
 * The accounts holding the calendar an `eid`'s second field names: the id with Google's domains
 * compacted (`shortCalendarId`), compared for equality. A field matching no id has lost its domain,
 * so its local part is compared instead, which names one account only when no other holds a
 * calendar by that name.
 */
function accountsHoldingCalendar<T extends EidAccount>(field: string, accounts: T[]): T[] {
  const shortIdOf = (id: string): string => shortCalendarId(id.trim()).toLowerCase();
  const exact = accounts.filter((account) => idsOf(account).some((id) => shortIdOf(id) === field));
  if (exact.length > 0) return exact;

  const localOf = (id: string): string => id.trim().toLowerCase().split('@')[0];
  const local = localOf(field);
  if (!local) return [];
  const byLocal = accounts.filter((account) => idsOf(account).some((id) => localOf(id) === local));
  return byLocal.length === 1 ? byLocal : [];
}

/**
 * The account an `eid` belongs to, or undefined when it names none of these accounts.
 *
 * The `eid`'s second field names the calendar, so an event link needs no `account` parameter. A
 * `ctok` only chooses among the accounts holding that calendar: anyone can write a query parameter,
 * so it cannot name one outside them. A shared calendar appears in both accounts, so the one on
 * screen answers; otherwise the caller asks.
 */
export function accountForEid<T extends EidAccount>(
  eid: string,
  accounts: T[],
  activeAccountId?: AccountId,
  ctok?: string,
): T | undefined {
  const parts = decodeEid(eid);
  if (!parts) return undefined;

  const field = parts.calendarId.trim().toLowerCase();
  if (!field) return undefined;

  const owners = accountsHoldingCalendar(field, accounts);
  if (owners.length === 0) return undefined;

  const named = ctok ? findAccountByIdOrEmail(owners, decodeCtok(ctok)) : undefined;
  if (named) return named;

  if (owners.length === 1) return owners[0];
  return owners.find((account) => account.id === activeAccountId);
}

/**
 * The `eid` for one occurrence of a series, built from any event of that series: every event of a
 * series carries the same calendar half, taken from its own `eid` rather than `calendarId`.
 */
export function buildOccurrenceEid(
  seriesEvent: NormalizedCalendarEvent,
  occurrenceId: string,
): string | undefined {
  const seriesEid = extractEid(seriesEvent);
  if (!seriesEid) return undefined;

  const parts = decodeEid(seriesEid);
  if (!parts) return undefined;
  return Buffer.from(`${occurrenceId} ${parts.calendarId}`, 'utf8').toString('base64url');
}

/**
 * The slot stamp the wire puts in a materialised occurrence id, in UTC: `20260918T084000Z` for a
 * timed occurrence, `20260918` for an all-day one.
 */
function occurrenceStamp(event: NormalizedCalendarEvent): string {
  const start = event.startTime;
  const pad = (value: number) => String(value).padStart(2, '0');
  const date = `${start.getUTCFullYear()}${pad(start.getUTCMonth() + 1)}${pad(start.getUTCDate())}`;
  if (event.isAllDay) return date;

  const time = `${pad(start.getUTCHours())}${pad(start.getUTCMinutes())}${pad(start.getUTCSeconds())}`;
  return `${date}T${time}Z`;
}

/**
 * The `eid` that names this event's own occurrence.
 *
 * An occurrence expanded from a series schedule inherits the web URL of the record it took its
 * fields from, so `extractEid` names *that* occurrence: the reveal opens nothing and an RSVP or a
 * delete drives the wrong one. Rebuilt from the occurrence's own slot, it names the chip on screen,
 * so every caller acting on one occurrence uses this.
 */
export function eventEid(event: NormalizedCalendarEvent): string | undefined {
  const eid = extractEid(event);
  if (!eid || !event.instanceId) return eid;

  const seriesId = event.seriesId ?? event.instanceId.replace(/_R\d{8}(?:T\d{6})?$/, '');
  return buildOccurrenceEid(event, `${seriesId}_${occurrenceStamp(event)}`) ?? eid;
}

export function eventUrlForEid(eid: string): string {
  return `https://www.google.com/calendar/event?eid=${encodeURIComponent(eid)}`;
}

/**
 * The `eid` an id names, whether it is a task's, a working location's composite, or an event's.
 *
 * Google's `/calendar/event?eid=` opens every one of them, checked against a live account: a task
 * and a working location both land on their panel. So there is nothing about the kind of entry to
 * filter on, and the only limit on sharing is which view is on screen.
 *
 * A working location's chip carries a composite rather than an eid, so its event id and calendar are
 * rebuilt from it: `_WL_<start>__<end>__<calendar>__<eventId>`, the last two base64url.
 */
export function shareableEid(
  chipId: string | undefined,
  events: readonly NormalizedCalendarEvent[] = [],
): string | undefined {
  if (!chipId) return undefined;
  const rebuilt = workingLocationEid(chipId);
  if (rebuilt) return rebuilt;

  const cached = events.find((event) => eventEid(event) === chipId || extractEid(event) === chipId);
  return (cached ? eventEid(cached) : undefined) ?? chipId;
}

/**
 * The cached event behind the id a page drew, for building a link that needs the event's own
 * fields.
 *
 * The panel is named by a chip; an occurrence this app expanded from a series keeps the series
 * instance's own eid, so the drawn id and the event on screen differ. This is what turns the
 * drawn id into the event whose start the `magical://` form must carry, and is undefined when
 * nothing cached accounts for the id, which is the common case for an event outside the polled
 * window.
 */
export function eventForSelectedId(
  events: readonly NormalizedCalendarEvent[],
  pageId: string,
): NormalizedCalendarEvent | undefined {
  return events.find((event) => eventEid(event) === pageId || extractEid(event) === pageId);
}

/** The eid a working location's composite chip names, or undefined for any other id. */
function workingLocationEid(chipId: string): string | undefined {
  if (!chipId.startsWith('_WL_')) return undefined;
  const parts = chipId.slice('_WL_'.length).split('__');
  if (parts.length !== 4) return undefined;
  const [, , calendar, eventId] = parts;
  if (!calendar || !eventId) return undefined;
  try {
    const id = Buffer.from(calendar, 'base64url').toString('utf8');
    return id ? Buffer.from(`${eventId} ${id}`, 'utf8').toString('base64url') : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The link a share offers for one event: Google's scheme, not `magical://`, which opens only on
 * this Mac. See `docs/magical/deep-links.md#sharing-an-event`.
 */
export function shareableEventLink(eid: string): string {
  return googleCalendarEventLink(eid) ?? eventUrlForEid(eid);
}

/** The https address of the same event, for a recipient with neither Magical nor the iOS app. */
export function shareableWebEventLink(eid: string): string {
  return eventUrlForEid(eid);
}

/**
 * Builds the most precise link the event supports. An all-day event's `at` is its date as a local
 * midnight, not the UTC instant the wire sent: both readers name the day with local getters, so the
 * raw instant sends a bank holiday to the day before west of UTC.
 */
export function buildEventLink(event: NormalizedCalendarEvent, accountId: AccountId): string {
  const start = event.isAllDay ? allDayLocalDate(event.startTime) : event.startTime;
  const at = encodeURIComponent(start.toISOString());
  const account = encodeURIComponent(accountId);
  const eid = eventEid(event);
  if (eid) {
    return `${MAGICAL_PROTOCOL}://event?account=${account}&eid=${encodeURIComponent(eid)}&at=${at}`;
  }
  return `${MAGICAL_PROTOCOL}://date?account=${account}&at=${at}`;
}

/** A feed URL as HTTP: `webcal://` and `ical://` become `https://`, including nested forms. */
export function normalizeFeedUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  const matchNested = /^(?:webcal|ical):\/\/(https?:\/\/.*)$/i.exec(trimmed);
  if (matchNested) return matchNested[1];
  return trimmed.replace(/^(?:webcal|ical):\/\//i, 'https://');
}

export interface SubscriptionLinkTarget {
  feedUrl: string;
  accountId?: AccountId;
}

function isHttpUrl(rawUrl: string): boolean {
  try {
    const { protocol } = new URL(rawUrl);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

/** Parses an optional account query parameter, logging a present but invalid value. */
function linkAccountId(url: URL, purpose: string): AccountId | undefined {
  const raw = url.searchParams.get('account');
  if (raw === null) return undefined;
  const accountId = parseAccountId(raw);
  if (!accountId) log.warn(`Ignoring an invalid account id on a ${purpose} link`);
  return accountId;
}

/** Parses a feed subscription link (`webcal://`, `ical://`, or `magical://subscribe?url=...`). */
export function parseSubscriptionLink(rawUrl: string): SubscriptionLinkTarget | null {
  try {
    const url = new URL(rawUrl);
    if (url.protocol === 'webcal:' || url.protocol === 'ical:') {
      const feedUrl = normalizeFeedUrl(rawUrl);
      return isHttpUrl(feedUrl) ? { feedUrl } : null;
    }
    if (url.protocol === `${MAGICAL_PROTOCOL}:`) {
      const kind = url.hostname || url.pathname.replace(/^\/+/, '');
      if (kind === 'subscribe' || kind === 'webcal') {
        const rawFeedUrl = url.searchParams.get('url');
        if (!rawFeedUrl) return null;
        const accountId = linkAccountId(url, 'feed subscription');
        const feedUrl = normalizeFeedUrl(rawFeedUrl);
        return isHttpUrl(feedUrl) ? { feedUrl, accountId } : null;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export interface ImportLinkTarget {
  filePath: string;
  accountId?: AccountId;
}

/** Parses an .ics file import deep link (`magical://import?file=...`). */
export function parseImportLink(rawUrl: string): ImportLinkTarget | null {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== `${MAGICAL_PROTOCOL}:`) return null;
    const kind = url.hostname || url.pathname.replace(/^\/+/, '');
    if (kind === 'import' || kind === 'ics') {
      const filePath = url.searchParams.get('file') || url.searchParams.get('path');
      if (!filePath) return null;
      const accountId = linkAccountId(url, 'calendar import');
      return { filePath, accountId };
    }
    return null;
  } catch {
    return null;
  }
}

/** Parses a `magical://` link. Returns null for anything it does not recognise. */
export function parseEventLink(rawUrl: string): EventLinkTarget | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== `${MAGICAL_PROTOCOL}:`) return null;

  // `magical://event?...` parses with "event" as the host, not the pathname.
  const kind = url.hostname || url.pathname.replace(/^\/+/, '');
  const accountId = linkAccountId(url, kind || 'calendar');

  // An unknown action is refused rather than treated as "open it": a link asking for something this
  // build cannot do should do nothing, not something else.
  const requested = url.searchParams.get('action') ?? 'reveal';
  if (!EVENT_LINK_ACTIONS.has(requested)) return null;
  const action = requested as EventLinkAction;
  const popout = parsePopout(url.searchParams.get('popout'), false);

  if (kind === 'event') {
    const eid = url.searchParams.get('eid');
    if (!eid) return null;
    // Older links carry no `at`. They still resolve; they just cannot say which day to route to
    // first.
    const date = parseAt(url.searchParams.get('at'));
    const target = {
      accountId,
      action,
      eid,
      ctok: url.searchParams.get('ctok') || undefined,
      popout: popout.value,
      popoutRecognised: popout.recognised,
    };
    return date ? { ...target, date } : target;
  }

  if (kind === 'date') {
    // Only an event can be answered, deleted or edited; a day is somewhere to look.
    if (action !== 'reveal') return null;
    const date = parseAt(url.searchParams.get('at'));
    if (!date) return null;
    const view = calendarViewFromLink(url.searchParams.get('view'));
    return view ? { accountId, action, date, view } : { accountId, action, date };
  }

  return null;
}

/**
 * The account a `magical://` launch link names, if any. Read before `AccountsManager` exists, so a
 * cold launch builds its first view for the account the link targets.
 */
export function accountIdFromLink(rawUrl: string): AccountId | undefined {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== `${MAGICAL_PROTOCOL}:`) return undefined;
    return linkAccountId(url, 'calendar launch');
  } catch {
    return undefined;
  }
}

function parseAt(raw: string | null): Date | undefined {
  if (!raw) return undefined;
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/**
 * The Google Calendar URL a link should navigate the account's view to: a day, in the view the link
 * named. Not `/r/eventedit/<eid>`, the edit form, one stray keystroke from changing a meeting.
 * `/r?eid=<eid>` opens the detail panel but only while the document loads, so it costs a reload.
 * See [`actions.md`](../../docs/magical/actions.md).
 */
export function resolveToCalendarUrl(target: EventLinkTarget, accountIndex = 0): string {
  const base = `https://calendar.google.com/calendar/u/${accountIndex}/r`;
  const date = target.date ?? new Date();
  // Year and agenda carry no day of their own, so the path stops at the month or the year.
  if (target.view === 'year') {
    return `${base}/year/${date.getFullYear()}`;
  }
  if (target.view === 'agenda') {
    return `${base}/agenda/${date.getFullYear()}/${date.getMonth() + 1}`;
  }
  const mode = target.view ?? 'day';
  return `${base}/${mode}/${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
}

/** The account view's editor route for an explicit `action=edit` link. */
export function resolveToEventEditUrl(eid: string, accountIndex = 0): string {
  return `https://calendar.google.com/calendar/u/${accountIndex}/r/eventedit/${encodeURIComponent(eid)}`;
}

/**
 * Whether a URL is a Google Calendar or Tasks route Magical renders in an account's
 * WebContentsView, so `magical://navigate?url=...` cannot load a third-party URL in an
 * authenticated partition.
 */
export function isAllowedCalendarNavigationUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'calendar.google.com' ||
      host === 'tasks.google.com' ||
      ((host === 'google.com' || host === 'www.google.com') &&
        (parsed.pathname === '/calendar' || parsed.pathname.startsWith('/calendar/')))
    );
  } catch {
    return false;
  }
}
