/**
 * Turns a link for one app's web interface into the other app's deep link.
 *
 * A calendar link in an email belongs in Magical, and a Gmail link in an event belongs in
 * Magimail: both are already running, both show the same Google data, and the browser is the
 * only place the link is guaranteed to be the wrong one. Nothing here guesses at which account
 * a link belongs to; the app on the other side opens its active account, which is the account
 * whose link you were looking at.
 */

export interface CrossAppLink {
  /** The app that should open this, as a deep-link scheme. */
  scheme: 'magimail' | 'magical';
  /** The URL to hand to macOS, which routes it to that app. */
  deepLink: string;
}

/** Bundle identifiers, so the caller can check the other app is installed before offering it. */
export const APP_BUNDLE_IDS = {
  magimail: 'com.alexhaslam.magimail',
  magical: 'com.alexhaslam.magical',
} as const;

/**
 * A Gmail or Google Calendar web address, as the deep link that opens it in our own app.
 *
 * Returns null for everything else, including the app's own internal navigation: a link that
 * stays inside one app never reaches the router at all, and a link to something else is the
 * browser's business.
 */
export function crossAppLink(rawUrl: string): CrossAppLink | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;

  const host = url.hostname.toLowerCase();
  if (host === 'mail.google.com' || host === 'gmail.com' || host === 'www.gmail.com') {
    return { scheme: 'magimail', deepLink: gmailDeepLink(url) };
  }
  if (host === 'calendar.google.com') {
    return { scheme: 'magical', deepLink: calendarDeepLink(url) };
  }
  if (
    (host === 'www.google.com' || host === 'google.com') &&
    (url.pathname === '/calendar' || url.pathname.startsWith('/calendar/'))
  ) {
    return { scheme: 'magical', deepLink: calendarDeepLink(url) };
  }
  if (host === 'tasks.google.com') {
    return { scheme: 'magical', deepLink: 'magical://tasks' };
  }
  return null;
}

/**
 * Google's own URL schemes, translated onto our routes.
 *
 * The shapes are Google's and can change; `docs/shared/deep-links.md` records what each one does.
 */
export function googleSchemeDeepLink(rawUrl: string): CrossAppLink | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }

  if (url.protocol === 'googlegmail:') return gmailSchemeDeepLink(url);
  if (url.protocol === 'googlecalendar:') return calendarSchemeDeepLink(url);
  return null;
}

/**
 * Google's two schemes, as the links our own share surfaces hand out.
 *
 * These are the outbound half of the conversion above, and they exist because a link that
 * leaves the machine has to open on the recipient's phone. `magical://` and `magimail://`
 * are ours alone: they name this Mac, and carry actions Google's forms cannot express, so
 * they stay the local and automation surface rather than something to send to a friend.
 * The https form is the second choice, for a recipient with neither app installed.
 */

/**
 * An event, as Google Calendar's own scheme names it.
 *
 * An `eid` names one occurrence rather than a series, so a link built from an occurrence's
 * own id lands on that occurrence and not on the series instance it was expanded from.
 * No account is carried: the `eid`'s second field already names the calendar it belongs to.
 *
 * Returns null for an empty id, which no link can be built from, leaving the caller with
 * the form it already had.
 */
export function googleCalendarEventLink(eid: string): string | null {
  if (!eid.trim()) return null;
  // Encoded because an eid is base64url with its padding kept, and `+`, `/` and `=` are
  // not legal unescaped in a query value. Google's own iOS app decodes the parameter.
  return `googlecalendar://event?eid=${encodeURIComponent(eid)}`;
}

/**
 * A conversation, as Gmail's own scheme names it.
 *
 * `conversationID` is `thread-f:<decimal>`, so a thread id in another form has to be
 * converted rather than passed through:
 *
 * - a legacy hex id is the same thread in another spelling, and is read as a number, which
 *   is the conversion `/sync/` already relies on;
 * - a decimal id is already the number the form wants;
 * - a `thread-f:` or `thread-a:` reference carries the number after the colon.
 *
 * Gmail's newer opaque ids (`FMfcgz…`) are a name for the thread and not a number, so no
 * decimal can be produced from one. Those return null, and the caller falls back to the
 * https form: a link that opens Gmail on a phone is better than an id iOS cannot read, and
 * better than nothing.
 *
 * `account` is the account's address, which is what iOS uses to pick among signed-in
 * accounts. It is omitted when there is none to name, which leaves each app on its own
 * active account rather than sending the recipient to an account they do not have.
 */
export function googleGmailConversationLink(threadRef: string, address?: string): string | null {
  const decimal = threadDecimal(threadRef);
  if (!decimal) return null;

  // Hand-built rather than through URLSearchParams, which would escape the colon. The
  // colon is what separates the reference's kind from its number, and Gmail's own links
  // spell it literally; an escaped one is not a form anything here has been tested against.
  const account = address?.trim() ? `&account=${encodeURIComponent(address.trim())}` : '';
  return `googlegmail://conversation/?conversationID=thread-f:${decimal}${account}`;
}

/**
 * The decimal a thread id names, or null when it does not name one.
 *
 * Accepts the forms a Gmail view or its page put in front of us, which is the same set
 * `toThreadReference` converts for the `/sync/` wire protocol: the canonical
 * `thread-f:`/`thread-a:` reference, a decimal id, and the legacy hex id Gmail's Atom feed
 * and older permalinks carry.
 *
 * Hex and decimal overlap on a string of nothing but digits, and the two readings give
 * different numbers. A digit string is read as decimal, because that is the form Gmail's
 * own permalinks use and a hex id of any age carries a letter; the hex branch is only
 * reached when one is there. Both lengths are loose for the same reason: `toThreadReference`
 * insists on exactly 16 hex digits because the `/sync/` wire wants an unambiguous payload,
 * while a link only has to name a thread, and `isGmailThreadId` already accepts ids of 10
 * characters and up.
 */
function threadDecimal(value: string): string | null {
  const clean = value.trim();
  const reference = /^thread-[fa]:(\d+)$/i.exec(clean);
  if (reference) return reference[1];

  if (/^\d{10,20}$/.test(clean)) return clean;

  if (/^[0-9a-f]{10,16}$/i.test(clean) && /[a-f]/i.test(clean)) {
    try {
      return BigInt(`0x${clean}`).toString();
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * A link that opens the thread in Magimail, which is the local and automation form.
 *
 * It takes the thread id rather than a number, because Magimail turns it into Gmail's own
 * route (`#inbox/<id>`), and that route understands every spelling. Narrowing it to a
 * number here would make our own link work in fewer places than the shared one for no gain,
 * and an opaque `FMfcgz…` id, which `googleGmailConversationLink` cannot use, works here.
 *
 * The address becomes the route's `account`, which `findAccountByIdOrEmail` resolves as an
 * internal id or a verified email. An address is used so this names the same person as the
 * shared form rather than a second way of saying it.
 */
export function magimailThreadLink(threadId: string, address?: string): string | null {
  const id = threadId.trim();
  if (!id || !isGmailThreadId(id)) return null;

  const account = address?.trim() ? `?account=${encodeURIComponent(address.trim())}` : '';
  return `magimail://thread/${id}${account}`;
}

/**
 * The thread reference both outbound forms describe, from the two places it can be read.
 *
 * The page is preferred because Gmail draws the canonical `thread-f:<decimal>` heading for
 * every thread, while the hash keeps whichever spelling the route that opened it used. The
 * URL is the fallback for a page that cannot be asked, which is the case for a view mid
 * teardown.
 *
 * Shared so the two forms cannot describe different threads: the shared link converts this
 * to a number, and the app's own link passes it through.
 */
export function resolveThreadRef(fromPage: string | null, fromUrl: string | null): string | null {
  for (const candidate of [fromPage, fromUrl]) {
    const ref = candidate?.trim();
    if (ref && isGmailThreadId(ref)) return ref;
  }
  return null;
}

/**
 * The route and whatever follows it.
 *
 * The two iOS schemes disagree about where the route lives: `googlegmail://conversation/`
 * puts it in the authority and `googlegmail:///co` puts it in the path. Reading both as one
 * path lets each route be matched once.
 */
function schemeRoute(url: URL): { route: string; rest: string } {
  const path = `${url.hostname ? `/${url.hostname}` : ''}${url.pathname}`;
  const [route = '', ...rest] = path.split('/').filter(Boolean);
  return { route: route.toLowerCase(), rest: rest.join('/') };
}

/** The deep link with the account the incoming link named, when it named one. */
function withAccount(deepLink: string, account: string | null): string {
  if (!account) return deepLink;
  const separator = deepLink.includes('?') ? '&' : '?';
  return `${deepLink}${separator}account=${encodeURIComponent(account)}`;
}

/** `googlegmail://`, whose two routes are a conversation and a compose form. */
function gmailSchemeDeepLink(url: URL): CrossAppLink | null {
  const { route } = schemeRoute(url);
  // `huid`, `authuser` and `from` also pick the sender on iOS. `huid` is a hash of the
  // account rather than the account, and `authuser` is an index into the browser's own
  // sign-in list, so neither names an account here; only the address does.
  const account = url.searchParams.get('account');

  if (route === 'conversation') {
    const threadId = threadRefFromSegment(url.searchParams.get('conversationID') ?? '');
    if (!threadId) return null;
    return { scheme: 'magimail', deepLink: withAccount(threadDeepLink(threadId), account) };
  }

  if (route === 'co') {
    const fields = new URLSearchParams();
    // Gmail's own compose form says `su` and the iOS route says `subject`, which it ignores
    // there. Magimail's compose route reads either, so it is normalised to `su` here.
    for (const [from, to] of [
      ['to', 'to'],
      ['cc', 'cc'],
      ['bcc', 'bcc'],
      ['subject', 'su'],
      ['body', 'body'],
    ] as const) {
      const value = url.searchParams.get(from);
      if (value) fields.set(to, value);
    }
    // A link carrying fields has to arrive with them, and only the popout compose can hold
    // them: in-window compose is Gmail's own box, opened empty by clicking Compose, and no
    // route fills it. A form with nothing in it stays in the account's view.
    if (fields.size > 0) fields.set('popout', '1');
    const query = fields.toString();
    return {
      scheme: 'magimail',
      deepLink: withAccount(`magimail://compose${query ? `?${query}` : ''}`, account),
    };
  }

  // A bare scheme is the inbox, which is where iOS lands.
  if (!route) return { scheme: 'magimail', deepLink: withAccount('magimail://inbox', account) };
  return null;
}

/**
 * Google's own calendar domains, as the one character an `eid` compacts each of them to.
 *
 * A calendar id ends in a domain, and Google replaces the four it owns with a single
 * letter when it encodes the id into an `eid`. A custom domain is not Google's to
 * abbreviate, so it is spelled out whole.
 */
const COMPACTED_CALENDAR_DOMAINS: Readonly<Record<string, string>> = {
  'gmail.com': 'm',
  'group.calendar.google.com': 'g',
  'group.v.calendar.google.com': 'v',
  'import.calendar.google.com': 'i',
};

/**
 * A calendar id as the second field of an `eid` spells it.
 *
 * The field is a compaction, not a truncation: `alex@gmail.com` is encoded as `alex@m`, so
 * the field diverges from the calendar id at the domain and is not a prefix of it. A
 * custom domain has no compact form and is returned with the id unchanged, which is how a
 * Workspace primary keeps its whole address in the field.
 *
 * The domain is compared without regard to case, as a host name is; the local part is
 * kept exactly as it was given, because it is what names the calendar.
 */
export function shortCalendarId(calendarId: string): string {
  const at = calendarId.lastIndexOf('@');
  if (at < 0) return calendarId;
  const domain = calendarId
    .slice(at + 1)
    .trim()
    .toLowerCase();
  const code = COMPACTED_CALENDAR_DOMAINS[domain];
  return code ? `${calendarId.slice(0, at)}@${code}` : calendarId;
}

/** `googlecalendar://`, whose routes are an event, a view and Google's create form. */
function calendarSchemeDeepLink(url: URL): CrossAppLink | null {
  const { route, rest } = schemeRoute(url);
  // iOS ignores `account` and `authuser` on this scheme. `account` is honoured here because
  // Magical's routes take one, and a link that names it should land in that account.
  const account = url.searchParams.get('account');

  // Any URL on the scheme carrying an `eid` opens that event; the path is ignored.
  const eid = url.searchParams.get('eid');
  if (eid) {
    // `ctok` names the account the link was made in, which the eid alone cannot always
    // say, so it is carried rather than dropped.
    const ctok = url.searchParams.get('ctok');
    const link = `magical://event?eid=${encodeURIComponent(eid)}&action=reveal${
      ctok ? `&ctok=${encodeURIComponent(ctok)}` : ''
    }`;
    return { scheme: 'magical', deepLink: withAccount(link, account) };
  }

  if (url.searchParams.get('action') === 'TEMPLATE') {
    const fields = new URLSearchParams({ action: 'TEMPLATE' });
    for (const key of ['text', 'dates', 'details', 'location', 'ctz', 'trp', 'crm', 'add']) {
      const value = url.searchParams.get(key);
      if (value) fields.set(key, value);
    }
    return {
      scheme: 'magical',
      deepLink: withAccount(`magical://create?${fields.toString()}`, account),
    };
  }

  const view = calendarViewDate(rest);
  if (view) {
    return {
      scheme: 'magical',
      deepLink: withAccount(
        `magical://date?at=${encodeURIComponent(view.at)}&view=${view.view}`,
        account,
      ),
    };
  }

  // A link carrying no event and no view leaves iOS on the day it was last showing.
  if (!route) return { scheme: 'magical', deepLink: withAccount('magical://open', account) };
  return null;
}

/**
 * The day a `googlecalendar://r/<view>/<year>[/<month>[/<day>]]` path names, and the view it
 * names it in.
 *
 * Matched against the scheme's fixed shape rather than through `dayFromPath`, which reads a
 * year out of any path and will not answer until a month is there too.
 */
function calendarViewDate(rest: string): { at: string; view: string } | null {
  const match = /^(day|week|month|year|agenda)\/(\d{4})(?:\/(\d{1,2}))?(?:\/(\d{1,2}))?$/.exec(
    rest,
  );
  if (!match) return null;

  const [, view, year, month = '1', day = '1'] = match;
  const m = Number(month);
  const d = Number(day);
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;

  return { at: dayLinkAt(Number(year), m, d), view };
}

/**
 * A calendar day as the `at` instant a `magical://date` link carries.
 *
 * The day a link names is a local date, and every reader of `at` names the day with local
 * getters: `resolveToCalendarUrl` and `AccountsManager.pathForDate`. Writing it as UTC
 * midnight would therefore open the day before west of UTC, which is the trap
 * `all-day.ts` documents and `buildEventLink` already avoids. So the instant is local
 * midnight, encoded back to UTC.
 */
function dayLinkAt(year: number, month: number, day: number): string {
  return new Date(year, month - 1, day).toISOString();
}

/** Gmail's folder views, as the deep links Magimail answers. */
const GMAIL_VIEW_ROUTES: Record<string, string> = {
  sent: 'sent',
  drafts: 'drafts',
  starred: 'starred',
  snoozed: 'snoozed',
  spam: 'spam',
  trash: 'trash',
  all: 'all',
  imp: 'important',
  important: 'important',
};

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function getParam(params: URLSearchParams, ...keys: string[]): string | null {
  for (const key of keys) {
    const direct = params.get(key);
    if (direct !== null) return direct;
  }
  for (const [k, v] of params.entries()) {
    if (keys.some((target) => target.toLowerCase() === k.toLowerCase())) {
      return v;
    }
  }
  return null;
}

/** Non-functional Google session and locale query params to ignore on root view routing. */
const IGNORABLE_ROOT_PARAMS = new Set(['authuser', 'pli', 'hl']);

function hasOnlyIgnorableParams(params: URLSearchParams): boolean {
  for (const key of params.keys()) {
    if (!IGNORABLE_ROOT_PARAMS.has(key.toLowerCase())) return false;
  }
  return true;
}

/**
 * Gmail addresses its views in the fragment: `#inbox/<thread>`, `#search/<query>`, `#sent`.
 *
 * The `u/<n>` segment is the account's position in the browser's own sign-in list, which has
 * nothing to do with our account ids, so it is dropped rather than misread as one.
 */
function gmailDeepLink(url: URL): string {
  // `?view=cm&to=…&su=…&body=…` is the compose link Gmail hands out.
  if (url.searchParams.get('view') === 'cm') {
    const fields = new URLSearchParams();
    for (const key of ['to', 'cc', 'bcc', 'su', 'subject', 'body']) {
      const value = url.searchParams.get(key);
      if (value) fields.set(key, value);
    }
    const query = fields.toString();
    return `magimail://compose${query ? `?${query}` : ''}`;
  }

  if (url.searchParams.get('extsrc') === 'mailto') {
    const rawTarget = url.searchParams.get('url');
    if (rawTarget) {
      try {
        const mailto = new URL(rawTarget);
        if (mailto.protocol === 'mailto:') {
          const fields = new URLSearchParams();
          const pathTo = mailto.pathname ? safeDecode(mailto.pathname).trim() : '';
          const queryTo = getParam(mailto.searchParams, 'to')?.trim() ?? '';
          const to = [pathTo, queryTo].filter(Boolean).join(',');
          if (to) fields.set('to', to);
          for (const key of ['subject', 'body', 'cc', 'bcc'] as const) {
            const value =
              key === 'subject'
                ? (getParam(mailto.searchParams, 'subject', 'su') ??
                  getParam(url.searchParams, 'subject', 'su'))
                : (getParam(mailto.searchParams, key) ?? getParam(url.searchParams, key));
            if (value) fields.set(key, value);
          }
          const query = fields.toString();
          return `magimail://compose${query ? `?${query}` : ''}`;
        }
      } catch {
        // Fall through to bare compose
      }
    }
    return 'magimail://compose';
  }

  const rawFragment = url.hash.replace(/^#/, '');
  const [fragment, fragmentQuery] = rawFragment.split('?');
  const hashParams = new URLSearchParams(fragmentQuery ?? '');
  const [view, ...rest] = fragment.split('/');

  const getQueryParam = (key: string): string | null =>
    url.searchParams.get(key) || hashParams.get(key);

  const wholeFragmentThread = threadRefFromSegment(fragment);
  if (wholeFragmentThread) {
    return threadDeepLink(wholeFragmentThread);
  }

  if (view === 'search') {
    const query = rest.join('/');
    return query
      ? `magimail://search?q=${encodeURIComponent(safeDecode(query))}`
      : 'magimail://inbox';
  }

  // A thread can sit under any mailbox, and under a label after the label's own segments.
  // `#all/FMfcgz…`, `#sent/FMfcgz…` and `#label/Work/FMfcgz…` all name one message.
  const candidate = view === 'label' || view === 'category' ? rest[rest.length - 1] : rest[0];
  const threadId = candidate ? threadRefFromSegment(candidate) : null;
  if (threadId) {
    return threadDeepLink(threadId);
  }

  for (const key of ['th', 'permthid']) {
    const value = getQueryParam(key);
    const ref = value ? threadRefFromSegment(value) : null;
    if (ref) return threadDeepLink(ref);
  }

  const route = GMAIL_VIEW_ROUTES[view];
  if (route) {
    return `magimail://${route}`;
  }

  if ((view === 'label' || view === 'category') && rest.length > 0) {
    return `magimail://${view}/${rest.join('/')}`;
  }

  const searchQuery = getQueryParam('q');
  const hasNoHashView = !fragment || fragment === 'inbox' || view === 'inbox';
  if (searchQuery && hasNoHashView) {
    return `magimail://search?q=${encodeURIComponent(searchQuery)}`;
  }

  const isCalendarSource = url.searchParams.get('extsrc') === 'cal' || url.searchParams.has('plid');
  if (isCalendarSource) {
    return `magimail://navigate?url=${encodeURIComponent(url.toString())}`;
  }

  const hasNoViewOrFolder = !fragment || fragment === 'inbox' || view === 'inbox';
  if (hasNoViewOrFolder && hasOnlyIgnorableParams(url.searchParams) && hashParams.size === 0) {
    return 'magimail://inbox';
  }

  return `magimail://navigate?url=${encodeURIComponent(url.toString())}`;
}

/**
 * Calendar addresses carry the date in the path and the event in the `eid` parameter.
 *
 * `at` is midnight on the day shown: the other app reveals the event, which is a moment, or
 * opens the day, which is a date, and midnight is the date without inventing a time.
 */
function calendarDeepLink(url: URL): string {
  // Google's add-to-calendar form. Keep the fields it understands and let Magical open its
  // own event editor with them, rather than rebuilding an editor or dropping the event.
  if (url.searchParams.get('action') === 'TEMPLATE') {
    const fields = new URLSearchParams({ action: 'TEMPLATE' });
    for (const key of ['text', 'dates', 'details', 'location', 'ctz', 'trp', 'crm', 'add']) {
      const value = url.searchParams.get(key);
      if (value) fields.set(key, value);
    }
    return `magical://create?${fields.toString()}`;
  }

  const query = url.searchParams.get('q');
  if (/\/search(?:\/|$)/.test(url.pathname)) {
    return query ? `magical://search?q=${encodeURIComponent(query)}` : 'magical://search';
  }
  if (query) {
    return `magical://search?q=${encodeURIComponent(query)}`;
  }

  if (/\/r\/tasks(?:\/|$)/.test(url.pathname)) {
    return 'magical://tasks';
  }

  const eid = url.searchParams.get('eid');
  if (eid) {
    let action = 'reveal';
    if (url.searchParams.get('action') === 'RESPOND') {
      const rst = url.searchParams.get('rst');
      if (rst === '1') {
        action = 'yes';
      } else if (rst === '2') {
        action = 'no';
      } else if (rst === '3') {
        action = 'maybe';
      }
    }
    return `magical://event?eid=${encodeURIComponent(eid)}&action=${action}`;
  }

  const eventEditMatch = /\/eventedit\/(?:copy\/)?([^/?#]+)/.exec(url.pathname);
  if (eventEditMatch) {
    return `magical://event?eid=${encodeURIComponent(eventEditMatch[1])}&action=reveal`;
  }

  const day = dayFromPath(url.pathname);
  if (day) {
    return `magical://date?at=${encodeURIComponent(day)}`;
  }

  const path = url.pathname.replace(/\/+$/, '');
  const isRootCalendarPath =
    !path || /^\/calendar(?:\/u\/\d+)?(?:\/r)?$/.test(path) || path === '/calendar/render';

  if (isRootCalendarPath && hasOnlyIgnorableParams(url.searchParams)) {
    return 'magical://open';
  }

  return `magical://navigate?url=${encodeURIComponent(url.toString())}`;
}

/**
 * A thread's deep link.
 *
 * The id is left as it is rather than percent-encoded: `isGmailThreadId` has already
 * restricted it to letters, digits, `_`, `-` and one colon, all of which are legal in a
 * path segment, and escaping the colon turns `thread-f:123` into `thread-f%3A123`, which
 * the app parses back as a thread id it cannot open.
 */
function threadDeepLink(threadId: string): string {
  return `magimail://thread/${threadId}`;
}

/**
 * The thread a fragment segment, `th` or `permthid` names, or null if it names none.
 *
 * Gmail's message permalink joins the two refs with a pipe: `thread-f:<id>|msg-f:<id>`.
 * Only the thread is a route, and Gmail's own web router cannot parse the pipe, so the
 * message half is dropped rather than carried into a navigation. Some emitters send the
 * pipe percent-encoded, which a URL's fragment keeps as `%7C`.
 */
function threadRefFromSegment(segment: string): string | null {
  const [thread] = segment.replace(/%7c/gi, '|').split('|');
  return thread && isGmailThreadId(thread) ? thread : null;
}

/** Gmail's opaque thread ids, legacy hex forms, and canonical permalink IDs (`thread-f:...`, `thread-a:...`). */
export function isGmailThreadId(value: string): boolean {
  return (
    /^(?:FMfcgz|KtbxL)[A-Za-z0-9]+$/.test(value) ||
    /^[0-9a-f]{10,16}$/i.test(value) ||
    /^thread-[fa]:[a-zA-Z0-9_-]+$/i.test(value)
  );
}

/** `/calendar/u/0/r/day/2026/11/5` and its `week`, `month` and `year` siblings. */
function dayFromPath(pathname: string): string | null {
  const parts = pathname.split('/').filter(Boolean);
  const yearIndex = parts.findIndex((part) => /^\d{4}$/.test(part));

  if (yearIndex === -1 || parts.length < yearIndex + 2) return null;

  const year = parts[yearIndex];
  const month = parts[yearIndex + 1];
  const day = parts[yearIndex + 2] ?? '1';
  if (!/^\d{1,2}$/.test(month) || !/^\d{1,2}$/.test(day)) return null;

  const m = Number(month);
  const d = Number(day);
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;

  return dayLinkAt(Number(year), m, d);
}
