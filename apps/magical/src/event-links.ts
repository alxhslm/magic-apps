import {
  findAccountByIdOrEmail,
  googleCalendarEventLink,
  googleSchemeDeepLink,
  shortCalendarId,
  type DeepLinkFailureKeys,
} from '@magic-apps/core';
import { allDayLocalDate } from './all-day.js';
import type { NormalizedCalendarEvent } from './calendar-decoder.js';
import { type CalendarView, calendarViewFromLink } from './calendar-routes.js';
import { createLogger, redactUrl } from '@magic-apps/core/logger';

const log = createLogger('EventLinks');

/**
 * event-links.ts
 *
 * `magical://` links pointing at a specific event, and the resolution back to a Google
 * Calendar URL.
 *
 * Two forms, deliberately. The precise one carries Google's `eid`; the fallback carries
 * only a date. A notification whose `eid` cannot be resolved must still open Magical on
 * the right day for the right account, because a dead link from a banner is worse than a
 * vague one. See `docs/magical/notifications.md#deep-links`.
 */

export const MAGICAL_PROTOCOL = 'magical';

/**
 * The wording of the dialog a link earns when it named an event that would not open.
 *
 * `deepLinkFailureReport` in `@magic-apps/core` decides whether a failure earns it; this is only
 * what the dialog says. It lives here rather than in `main.ts` so the catalogue test can reach it
 * without booting the app.
 */
export const DEEP_LINK_FAILURE_KEYS: DeepLinkFailureKeys = {
  title: 'dialog.deepLinkFailed.title',
  message: 'dialog.deepLinkFailed.eventMessage',
  detail: 'dialog.deepLinkFailed.eventDetail',
  dismiss: 'dialog.ok',
};

/** Google Calendar's own scheme, which its iOS app declares and which a shared link carries. */
export const GOOGLE_CALENDAR_PROTOCOL = 'googlecalendar';

/**
 * An incoming link as the `magical://` link that opens the same thing.
 *
 * A `googlecalendar://` link is converted to our own route, and every other URL passes through.
 * Invalid links are dropped.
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
 * What a link asks to be done with the event it names.
 *
 * `reveal` is the default and the only one that asks to look at something; the rest
 * are triage, answered in the account's own view without moving the window. They are
 * the actions a meeting banner offers, reachable without one.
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

/**
 * The `popout` parameter, as a link spells it.
 *
 * `1` asks for a window, `0` for the account's view, and an omitted value leaves the route's
 * own default in place. Anything else is reported as unrecognised so the caller can log it
 * and use that default, rather than failing a link over one bad parameter.
 */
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
 * Where a `magical://create` link puts its editor.
 *
 * A window by default, because a link asks for an event to be written rather than for the
 * account's view to move to the Create form; Magimail's compose link answers the same way. The
 * widget's New Event already opens a window, and `popout=0` asks for the account view instead.
 *
 * Pure so the default is testable: it lives in the dispatch, which a suite cannot import.
 */
export function createPopoutDefault(raw: string | null): boolean {
  return parsePopout(raw, true).value;
}

export interface EventLinkTarget {
  accountId?: string;
  /** What to do with the event; opening it is what a link means by default. */
  action: EventLinkAction;
  /** Google's opaque event id, base64url of `<eventId> <calendarId>`. */
  eid?: string;
  /**
   * The account the link was made in, base64url of its address.
   *
   * A `googlecalendar://` link from a phone carries one. It is the only part of a link
   * that names an account rather than a calendar, and it is only trusted to choose between
   * accounts that can open the event the `eid` names.
   */
  ctok?: string;
  /**
   * The day to open.
   *
   * Carried by both forms, not just the fallback: an `eid` names an event but not where
   * it sits, and revealing one means routing to its day before its chip exists to click.
   */
  date?: Date;
  /**
   * The calendar view the link asked for, when it named one.
   *
   * `googlecalendar://r/week/2026/11/5` opens that week; a link naming no view opens the day.
   */
  view?: CalendarView;
  /** Whether an edit link asked for the editor in a window of its own. */
  popout?: boolean;
  /** False when the link carried a `popout` value this build does not know. */
  popoutRecognised?: boolean;
}

/**
 * Pulls the `eid` out of an event's web URL.
 *
 * Read rather than constructed: `eid` is base64url of `<eventId> <calendarId>` with
 * padding stripped, and the exact calendar id Google encodes is not always the one on
 * the event tuple. The wire hands us the finished URL, so use it.
 */
export function extractEid(event: NormalizedCalendarEvent): string | undefined {
  // An occurrence of a recurring task is named by the grid rather than by a link.
  if (event.chipEid) return event.chipEid;
  if (!event.webUrl) return undefined;
  try {
    // Read the raw query rather than going through `searchParams`, which decodes `+` as
    // a space. Real eids are base64url so it does not arise today, but a silently
    // mangled eid produces a deep link that opens the wrong thing rather than failing.
    const query = new URL(event.webUrl).search;
    const match = /[?&]eid=([^&]*)/.exec(query);
    return match ? decodeURIComponent(match[1]) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The two halves an `eid` is built from.
 *
 * An `eid` is base64url of `"<eventId> <calendarId>"`, and a calendar id never contains a
 * space, so the first one separates them. Returns undefined for anything that does not
 * decode to that shape.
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
 * Whether an `eid` is one Google could have produced, rather than any base64url that decodes
 * to a space.
 *
 * The second half is a calendar id, and every calendar id Google issues is an address, so a
 * link whose calendar half is not one names no event. Checked before an `eid` is treated as
 * naming something, because that is what decides whether a failure is worth a dialog, and a
 * custom scheme is a surface any page can launch: without this, `eid=aGVsbG8gd29ybGQ` is
 * enough to raise a dialog over whatever the user was doing. The charset check also stops a
 * newline in a decoded id forging a log line.
 */
export function isWellFormedEid(eid: string): boolean {
  const parts = decodeEid(eid);
  if (!parts) return false;
  if (!/^[A-Za-z0-9_-]+$/.test(parts.eventId)) return false;
  return /^[^\s@]+@[^\s@]+$/.test(parts.calendarId);
}

/** An account, and the calendars it owns, as an `eid` names them. */
type EidAccount = {
  id: string;
  email?: string;
  calendarIds?: string[];
  calendars?: { id: string }[];
};

/** Every id an account answers to: its own address and each calendar it lists. */
function idsOf(account: EidAccount): string[] {
  return [
    ...(account.email ? [account.email] : []),
    ...(account.calendarIds ?? []),
    ...(account.calendars ?? []).map((calendar) => calendar.id),
  ];
}

/**
 * The address a `ctok` names.
 *
 * It is base64url of the account's address, and a link may carry the padding or leave it
 * off, so both are accepted. Anything else decodes to bytes no account is named by, which
 * is reported as no address rather than as an error.
 */
function decodeCtok(ctok: string): string | undefined {
  return Buffer.from(ctok, 'base64url').toString('utf8').trim() || undefined;
}

/**
 * The accounts that hold the calendar an `eid`'s second field names.
 *
 * The field is the calendar id with Google's own domains compacted, which is what
 * `shortCalendarId` produces, so it is compared for equality against each account's own
 * address and against each calendar id it lists. A field that matches neither has lost the
 * domain it was compacted from, and its local part is compared instead: that names one
 * account only when no other holds a calendar or an address by the same name.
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
 * An `eid` carries the calendar it belongs to as its second field, so an event link needs
 * no `account` parameter: the id names one. That is what lets a
 * `googlecalendar://event?eid=...` link from a phone open without asking.
 *
 * A `ctok` names the account the link was made in, and chooses between the accounts that
 * hold the calendar. It cannot name an account outside them: it is a query parameter
 * anyone can write, and a link that revealed an event in an account that does not hold it
 * would open nothing.
 *
 * A calendar shared between two accounts appears in both, and either account can open an
 * event on it, so the one on screen answers. When it is not one of them, and more than one
 * account carries the calendar, the link names none of them and the caller asks.
 */
export function accountForEid<T extends EidAccount>(
  eid: string,
  accounts: T[],
  activeAccountId?: string,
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
 * The `eid` for one occurrence of a series, built from any event of that series.
 *
 * The calendar id is taken from the event's own `eid` rather than from `calendarId`,
 * because it is the one Google itself encoded and it is what the chip will carry. Any
 * event of the series will do, since all of them carry the same calendar half.
 *
 * Returns undefined when the event has no readable `eid`, leaving the caller with the
 * link it already had: wrong, but no worse than before, and better than a link to
 * nothing.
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
 * The slot stamp the wire puts in a materialised occurrence id, in UTC.
 *
 * `20260918T084000Z` for a timed occurrence and `20260918` for an all-day one. An
 * all-day event's instant is midnight UTC, so its date is the same through either set of
 * getters; a timed event is an instant, and UTC is the spelling Google uses for its slot
 * whatever zone the event itself is in.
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
 * `extractEid` reads the event's own web URL. For an occurrence this app expanded from the
 * series schedule, that URL is inherited from the record the occurrence took its fields
 * from — the series' newest materialised instance, or the master when none is placed —
 * so it names *that* occurrence and not this one. Google's grid labels each chip with the
 * occurrence's own id, so an `eid` read from the inherited URL matches no chip: the reveal
 * routes to the right day and opens nothing, and an RSVP or a delete drives the wrong one.
 *
 * Rebuilt here from the occurrence's own slot, the eid names the chip that is on screen.
 * Every caller that acts on one occurrence uses this rather than `extractEid`; an
 * occurrence whose inherited `eid` was already right rebuilds to the same bytes. An
 * occurrence the wire returned carries its own `eid` and is left alone, as is a task's chip
 * id, which is not an `eid` at all.
 */
export function eventEid(event: NormalizedCalendarEvent): string | undefined {
  const eid = extractEid(event);
  if (!eid || !event.instanceId) return eid;

  const seriesId = event.seriesId ?? event.instanceId.replace(/_R\d{8}(?:T\d{6})?$/, '');
  return buildOccurrenceEid(event, `${seriesId}_${occurrenceStamp(event)}`) ?? eid;
}

/** The web URL carrying an `eid`, in the shape the wire uses. */
export function eventUrlForEid(eid: string): string {
  return `https://www.google.com/calendar/event?eid=${encodeURIComponent(eid)}`;
}

/**
 * Filters a drawn id down to the chips that name an event.
 *
 * A task's chip and its panel id, and a working location's composite, all open nothing at
 * `/calendar/event?eid=`. This is not `isEditableEid`, which tests the same prefixes: a
 * read-only calendar's event cannot be edited and can still be shared.
 */
const UNSHAREABLE_ID = /^(?:ttb_|_WL_|tasks_)/;

/** Whether an id names an event a link can open. */
export function isShareableEid(id: string | undefined): boolean {
  return Boolean(id) && !UNSHAREABLE_ID.test(id as string);
}

/**
 * The `eid` of the occurrence on screen, from the id the event's panel carries.
 *
 * The panel is named by the id of the chip it was opened from, and for an occurrence this
 * app expanded from a series schedule that id is the occurrence's own, while the event
 * behind it inherited its fields, and its web URL, from the series instance Google placed
 * last. Resolving the chip id through `eventEid` is what makes the link name the
 * occurrence on screen: an expanded occurrence rebuilds its eid from its own slot, so the
 * link lands on the panel the user is looking at rather than on another week of the
 * series.
 *
 * A chip id nothing cached accounts for is used as it stands. It is the id Google drew, so
 * it names the occurrence; an event outside the polled window is the common case and it
 * still has a link.
 */
export function shareableEid(
  chipId: string | undefined,
  events: readonly NormalizedCalendarEvent[] = [],
): string | undefined {
  if (!chipId || !isShareableEid(chipId)) return undefined;

  const cached = events.find((event) => eventEid(event) === chipId || extractEid(event) === chipId);
  return (cached ? eventEid(cached) : undefined) ?? chipId;
}

/**
 * The link a share offers for one event, which is Google's own scheme.
 *
 * The one place an `eid` becomes something to send, so both forms are decided here rather
 * than at every caller. This is the scheme form because a shared link has to open on the
 * recipient's phone, and `magical://` opens nothing but this Mac; the https form is
 * `shareableWebEventLink`, offered beside it as Copy Web Link for a recipient with neither
 * app installed.
 *
 * An empty id is the one case `googleCalendarEventLink` refuses, and it cannot arrive here:
 * `getSelectedEventId` has already dropped it. The https form is the fallback anyway, so a
 * surface built from a new caller cannot share an empty string.
 */
export function shareableEventLink(eid: string): string {
  return googleCalendarEventLink(eid) ?? eventUrlForEid(eid);
}

/**
 * A `magical://` event link for an event with no cached start time to place it.
 *
 * `buildEventLink` carries `at` so a reveal can route to the day before its chip exists, and
 * that needs the event. An event outside the polled window is the common case for a panel, and
 * its id alone still names something worth sending to a Shortcut: the reveal opens the event
 * without moving to its day first.
 */
export function eventLinkForEid(eid: string, accountId: string): string {
  return `${MAGICAL_PROTOCOL}://event?account=${encodeURIComponent(
    accountId,
  )}&eid=${encodeURIComponent(eid)}`;
}

/**
 * The https address of the same event, for a recipient with neither Magical nor the iOS app.
 *
 * Also the form to reach for inside this machine when a browser is the destination, since a
 * `googlecalendar://` link would come back to this app.
 */
export function shareableWebEventLink(eid: string): string {
  return eventUrlForEid(eid);
}

/**
 * Builds the most precise link the event supports.
 *
 * The `at` an all-day event carries is the date it is on, written as a local midnight rather
 * than the UTC midnight instant the wire sent. Both readers of it — `resolveToCalendarUrl`
 * here and `AccountsManager.pathForDate` — name the day with local getters, so the raw
 * instant would send a bank holiday to the day before west of UTC. A timed event is an
 * instant and is carried as it is.
 */
export function buildEventLink(event: NormalizedCalendarEvent, accountId: string): string {
  const start = event.isAllDay ? allDayLocalDate(event.startTime) : event.startTime;
  const at = encodeURIComponent(start.toISOString());
  const account = encodeURIComponent(accountId);
  const eid = eventEid(event);
  if (eid) {
    return `${MAGICAL_PROTOCOL}://event?account=${account}&eid=${encodeURIComponent(eid)}&at=${at}`;
  }
  return `${MAGICAL_PROTOCOL}://date?account=${account}&at=${at}`;
}

/**
 * Converts a feed URL (e.g. `webcal://example.com/cal.ics` or `ical://...`) to an HTTP/HTTPS URL.
 * Handles forms like `webcal://https://example.com/feed` as well as `webcal://example.com/feed`.
 */
export function normalizeFeedUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  const matchNested = /^(?:webcal|ical):\/\/(https?:\/\/.*)$/i.exec(trimmed);
  if (matchNested) return matchNested[1];
  return trimmed.replace(/^(?:webcal|ical):\/\//i, 'https://');
}

export interface SubscriptionLinkTarget {
  feedUrl: string;
  accountId?: string;
}

function isHttpUrl(rawUrl: string): boolean {
  try {
    const { protocol } = new URL(rawUrl);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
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
        const accountId = url.searchParams.get('account') || undefined;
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
  accountId?: string;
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
      const accountId = url.searchParams.get('account') || undefined;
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
  const accountId = url.searchParams.get('account') || undefined;

  // An unknown action is refused rather than quietly treated as "open it". A link
  // asking for something this build cannot do should do nothing, not something else.
  const requested = url.searchParams.get('action') ?? 'reveal';
  if (!EVENT_LINK_ACTIONS.has(requested)) return null;
  const action = requested as EventLinkAction;
  const popout = parsePopout(url.searchParams.get('popout'), false);

  if (kind === 'event') {
    const eid = url.searchParams.get('eid');
    if (!eid) return null;
    // Older links carry no `at`. They still name the event, so they resolve; they just
    // cannot say which day to route to first.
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
 * The account a `magical://` launch link names, if any.
 *
 * Read before `AccountsManager` exists so a cold launch from a widget, a
 * notification or an external launcher builds its first view for the account the
 * link targets. `event`, `date` and `search` carry `account`; `create` and
 * `open` do not, and a link with no account or an unparseable one leaves the choice
 * to the caller.
 */
export function accountIdFromLink(rawUrl: string): string | undefined {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== `${MAGICAL_PROTOCOL}:`) return undefined;
    return url.searchParams.get('account') || undefined;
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
 * The Google Calendar URL a link should navigate the account's view to.
 *
 * A day, in the view the link asked for. `/r/eventedit/<eid>` names the event more precisely
 * and is the wrong place to send anyone: it is the edit form, so a link that failed to open
 * the event would leave the user in an editor they never asked for, one stray keystroke from
 * changing a meeting. Opening the event is the reveal path's job, and when that does not work
 * the honest answer is the day it is on, not a form.
 *
 * The view is the one the link named, which is `googlecalendar://r/week/2026/11/5` opening
 * that week rather than only its first day. A link naming no view opens the day.
 *
 * `/r?eid=<eid>` is the third option: it opens the detail panel rather than the editor.
 * It is not a fallback this can use, because Calendar acts on the eid only while loading
 * the document, so it costs a reload where a day route costs nothing. See
 * [`actions.md`](../../docs/magical/actions.md) for the measurement and for the two views
 * that use it because they draw no chip to click.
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
 * Whether a target URL points to a Google Calendar or Tasks route that Magical is
 * built to render inside an account's WebContentsView.
 *
 * Prevents `magical://navigate?url=...` from loading arbitrary third-party URLs in
 * an authenticated session partition.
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
