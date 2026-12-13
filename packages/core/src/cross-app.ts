/**
 * Turns a link for one app's web interface into the other app's deep link. Nothing here guesses an
 * account; the other app opens its active one.
 */

export interface CrossAppLink {
  scheme: 'magimail' | 'magical';
  deepLink: string;
}

/** Bundle identifiers, so the caller can check the other app is installed before offering it. */
export const APP_BUNDLE_IDS = {
  magimail: 'com.alexhaslam.magimail',
  magical: 'com.alexhaslam.magical',
} as const;

/** A Gmail or Google Calendar web address as our own deep link; null for anything else. */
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

/** Google's own URL schemes, translated onto our routes; see `docs/shared/deep-links.md`. */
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
 * An event, as Google Calendar's own scheme names it. An `eid` names one occurrence, not its
 * series, and its second field names the calendar, so no account is carried.
 */
export function googleCalendarEventLink(eid: string): string | null {
  if (!eid.trim()) return null;
  // An id can carry base64 `+`, `/` or `=`, none of which is legal unescaped in a query value.
  return `googlecalendar://event?eid=${encodeURIComponent(eid)}`;
}

/**
 * A conversation, as Gmail's own scheme names it. `conversationID` is `thread-f:<decimal>`, so
 * another form of id is converted; an opaque `FMfcgz…` one has no decimal and returns null.
 */
export function googleGmailConversationLink(threadRef: string, address?: string): string | null {
  const decimal = threadDecimal(threadRef);
  if (!decimal) return null;

  // Not through URLSearchParams, which escapes the colon Gmail's own links spell literally.
  const account = address?.trim() ? `&account=${encodeURIComponent(address.trim())}` : '';
  return `googlegmail://conversation/?conversationID=thread-f:${decimal}${account}`;
}

/**
 * The decimal a thread id names, or null when it does not name one. Looser than
 * `toThreadReference`, which insists on 15-20 decimal digits and 16 hex for the `/sync/` wire.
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
 * A link that opens the thread in Magimail. It takes the thread id because Magimail turns it into
 * Gmail's route (`#inbox/<id>`), which understands every spelling.
 */
export function magimailThreadLink(threadId: string, address?: string): string | null {
  const id = threadId.trim();
  if (!id || !isGmailThreadId(id)) return null;

  const account = address?.trim() ? `?account=${encodeURIComponent(address.trim())}` : '';
  return `magimail://thread/${id}${account}`;
}

/**
 * The route and whatever follows it. The two iOS schemes disagree about where the route lives:
 * `googlegmail://conversation/` puts it in the authority, `googlegmail:///co` in the path.
 */
function schemeRoute(url: URL): { route: string; rest: string } {
  const path = `${url.hostname ? `/${url.hostname}` : ''}${url.pathname}`;
  const [route = '', ...rest] = path.split('/').filter(Boolean);
  return { route: route.toLowerCase(), rest: rest.join('/') };
}

function withAccount(deepLink: string, account: string | null): string {
  if (!account) return deepLink;
  const separator = deepLink.includes('?') ? '&' : '?';
  return `${deepLink}${separator}account=${encodeURIComponent(account)}`;
}

/** `googlegmail://`, whose two routes are a conversation and a compose form. */
function gmailSchemeDeepLink(url: URL): CrossAppLink | null {
  const { route } = schemeRoute(url);
  // `huid`, `authuser` and `from` also pick the sender on iOS, but neither of the first two names
  // an account here: one is a hash and the other an index into the browser's sign-in list.
  const account = url.searchParams.get('account');

  if (route === 'conversation') {
    const threadId = threadRefFromSegment(url.searchParams.get('conversationID') ?? '');
    if (!threadId) return null;
    return { scheme: 'magimail', deepLink: withAccount(threadDeepLink(threadId), account) };
  }

  if (route === 'co') {
    const fields = new URLSearchParams();
    // Gmail's compose form says `su` and the iOS route says `subject`; Magimail reads either, so it
    // is normalised to `su` here.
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
    // Only the popout compose can hold fields: in-window compose is Gmail's own box, opened empty.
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

/** Google's own calendar domains as the single character an `eid` compacts each of them to. */
const COMPACTED_CALENDAR_DOMAINS: Readonly<Record<string, string>> = {
  'gmail.com': 'm',
  'group.calendar.google.com': 'g',
  'group.v.calendar.google.com': 'v',
  'import.calendar.google.com': 'i',
};

/**
 * A calendar id as the second field of an `eid` spells it. The field is a compaction, not a
 * truncation: `alex@gmail.com` becomes `alex@m`, so it diverges at the domain and is not a prefix
 * of the id. A custom domain has no compact form and comes back unchanged.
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
  // iOS ignores `account` and `authuser` here; `account` is honoured because Magical takes one.
  const account = url.searchParams.get('account');

  // Any URL on the scheme carrying an `eid` opens that event; the path is ignored.
  const eid = url.searchParams.get('eid');
  if (eid) {
    // `ctok` names the account the link was made in, which the eid alone cannot always say.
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
 * The day a `googlecalendar://r/<view>/<year>[/<month>[/<day>]]` path names, and the view it names
 * it in. Matched against the scheme's fixed shape, not `dayFromPath`.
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
 * A calendar day as the `at` instant a `magical://date` link carries. Every reader of `at` names
 * the day with local getters, so UTC midnight would open the day before west of UTC; `all-day.ts`
 * documents the trap.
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
 * Gmail addresses its views in the fragment: `#inbox/<thread>`, `#search/<query>`, `#sent`. The
 * `u/<n>` segment is the browser's own sign-in index, so it is dropped rather than misread as our
 * account id.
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

  // A thread can sit under any mailbox, and under a label after the label's own segments:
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
 * Calendar addresses carry the date in the path and the event in the `eid` parameter. `at` is
 * midnight on the day shown, which is the date without inventing a time.
 */
function calendarDeepLink(url: URL): string {
  // Google's add-to-calendar form: keep the fields it understands and let Magical's own editor open
  // with them, rather than dropping the event.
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
 * A thread's deep link. The id is left unencoded: `isGmailThreadId` has restricted it to letters,
 * digits, `_`, `-` and one colon, all legal in a path segment. Escaping the colon turns
 * `thread-f:123` into `thread-f%3A123`, which the app cannot open.
 */
function threadDeepLink(threadId: string): string {
  return `magimail://thread/${threadId}`;
}

/**
 * The thread a fragment segment, `th` or `permthid` names, or null if it names none. Gmail's
 * message permalink joins two refs with a pipe: `thread-f:<id>|msg-f:<id>`. Only the thread is a
 * route, so the message half is dropped; some emitters send the pipe percent-encoded, which a
 * fragment keeps as `%7C`.
 */
function threadRefFromSegment(segment: string): string | null {
  const [thread] = segment.replace(/%7c/gi, '|').split('|');
  return thread && isGmailThreadId(thread) ? thread : null;
}

/** Gmail's opaque thread ids, legacy hex forms, and canonical permalink ids (`thread-f:...`). */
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
