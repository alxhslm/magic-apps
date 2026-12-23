/**
 * Parses the various different forms of URL Gmail uses for a thread.
 *
 * Which id form a thread carries depends on the route that opened it: a legacy hex id, an
 * opaque `FMfcgz…` id, or a permalink reference such as `thread-f:187677978649…`. They are
 * parsed here so a caller never has to know which one it was handed.
 */

const MAILBOXES = 'inbox|all|sent|starred|snoozed|trash|spam|drafts|imp|chats|section_default';

/** A canonical permalink reference, which Gmail writes where a plain thread id would go. */
const REFERENCE = 'thread-[fa]:[a-zA-Z0-9_-]+';

/** A page of a list, not a thread. Short enough to fail the length test, so it is excluded first. */
const PAGINATION = String.raw`(?!p\d+$)`;

const REFERENCE_ONLY = new RegExp(`^${REFERENCE}$`, 'i');
const MAILBOX_THREAD = new RegExp(
  `^(?:${MAILBOXES})/${PAGINATION}(?:${REFERENCE}|[A-Za-z0-9_-]{5,})$`,
  'i',
);
const CATEGORY_THREAD = new RegExp(
  `^category[~/][^/]+/${PAGINATION}(?:${REFERENCE}|[A-Za-z0-9_-]{5,})$`,
  'i',
);

/** Whether a value is a whole permalink reference, as `#thread-f:<id>` and `permthid=` spell it. */
export function isThreadReference(value: string): boolean {
  return REFERENCE_ONLY.test(value);
}

/**
 * Whether the URL is a thread route, which is the gate every thread action asks before it
 * acts: Copy Link, Share Link, Print, Export as PDF, the reply controls and the toolbar state.
 *
 * A print (`view=pt`) or popout (`view=cv`) view and a `th` or `permthid` parameter name a
 * thread with no hash at all, which is how a permalink opened in a new window arrives.
 */
export function isThreadUrl(url: string): boolean {
  try {
    const urlObj = new URL(url);

    if (urlObj.searchParams.has('th') || urlObj.searchParams.has('permthid')) return true;
    const viewParam = urlObj.searchParams.get('view');
    if (viewParam === 'cv' || viewParam === 'pt') return true;

    const cleanHash = urlObj.hash.replace(/^#/, '').split('?')[0];
    if (!cleanHash) return false;

    if (REFERENCE_ONLY.test(cleanHash)) return true;
    if (MAILBOX_THREAD.test(cleanHash)) return true;
    if (CATEGORY_THREAD.test(cleanHash)) return true;

    // Labels and search carry the thread after the query or the label's own segments, so
    // only the last one can be the thread.
    const parts = cleanHash.split('/');
    const prefix = parts[0].toLowerCase();
    if (prefix !== 'label' && prefix !== 'search' && prefix !== 'advanced-search') return false;
    if (parts.length < 3) return false;
    return isThreadId(parts[parts.length - 1]);
  } catch {
    return false;
  }
}

/**
 * The thread id a URL names, or null when it names none.
 *
 * The same id rule as the gate above, read from whatever hash Gmail hands over rather than
 * only the routes the gate recognises: once the view is on a thread, the caller needs the id,
 * and a route this function does not know is no reason to withhold one. It is asked before
 * routing, by the calendar-source resolver and by an open, neither of which has a gate first.
 *
 * `threadIdFromUrl` returns a permalink reference whole. It is the id Gmail's own routes accept, so
 * unwrapping it here would mean every caller rebuilding the form it arrived in.
 *
 * Serialised into the resolver page, so it may not import anything: the pattern it tests against
 * arrives as `REFERENCE` in that page's scope instead, declared by `THREAD_ID_PRELUDE`. The name
 * narrows the risk rather than removing it, so `THREAD_ID_PRELUDE` is tested in a page context.
 */
export function threadIdFromUrl(url: string): string | null {
  if (!url) return null;
  try {
    const urlObj = new URL(url);

    const thParam = urlObj.searchParams.get('th') || urlObj.searchParams.get('permthid');
    if (thParam && thParam.trim().length >= 10) return thParam.trim();

    const cleanHash = urlObj.hash.replace(/^#/, '').split('?')[0];
    if (!cleanHash) return null;
    if (new RegExp('^' + REFERENCE + '$', 'i').test(cleanHash)) return cleanHash;

    const parts = cleanHash.split('/');
    if (parts.length < 2) return null;
    const lastPart = parts[parts.length - 1];
    return isThreadId(lastPart) ? lastPart : null;
  } catch {
    return null;
  }
}

/** `extractThreadIdFromUrl` under the name the window has always called it. */
export const extractThreadIdFromUrl = threadIdFromUrl;

/**
 * Whether a hash segment is a thread id.
 *
 * Gmail spells the id three ways and only the length test carries all of them, because the
 * opaque forms have no fixed prefix. The two shape tests are here so an id is still recognised
 * if Gmail ever writes one shorter than that, which Gmail does not today.
 *
 * Serialised beside `threadIdFromUrl` for the resolver page, so it reads `REFERENCE` from that
 * page's scope rather than this module's.
 */
export function isThreadId(segment: string): boolean {
  if (!segment || /^p\d+$/i.test(segment)) return false;
  if (new RegExp('^' + REFERENCE + '$', 'i').test(segment)) return true;
  if (/^(?:FMfcg|KtbxL)/i.test(segment)) return true;
  return /^[0-9a-fA-F]{10,}$/.test(segment) || segment.length >= 10;
}

/**
 * The two functions above, as source the resolver page can carry.
 *
 * A page cannot import a module, and the resolver runs inside a hidden window whose address
 * carries no thread at all: the id is only in the card's markup. The pattern the functions test
 * against is interpolated once, from `REFERENCE`, and declared in the page scope they close over,
 * so the two never carry a copy of it. `var` and the cached object follow `DOM_DRIVE_PREAMBLE`,
 * because every script in a page shares one context and a re-run must redeclare harmlessly.
 */
export const THREAD_ID_PRELUDE = `
var { isThreadId, threadIdFromUrl } = (() => {
  if (window.__magicThreadIds) return window.__magicThreadIds;
  // The one constant the two serialised functions read. Declaring it here is what lets them
  // name the pattern instead of repeating it.
  var REFERENCE = '${REFERENCE}';
  ${isThreadId.toString()}
  ${threadIdFromUrl.toString()}
  return (window.__magicThreadIds = { isThreadId, threadIdFromUrl });
})();
`;

/**
 * What the resolver reads out of a calendar-source card, as source the page can evaluate.
 *
 * The card carries the thread in its own markup, and the resolver window's address names the
 * source link rather than the thread, so an id has to be found in the document. The attributes
 * come first because they name the thread outright; a link on the card is the fallback, read as
 * the address it is, so a permalink's `permthid` is understood colon and all.
 *
 * Exported so a test runs it against a fake document. A selector that stopped matching is
 * otherwise invisible: every caller only ever checked that a string was sent to the page.
 */
export const RESOLVER_THREAD_ID_PROBE = `(() => {
  const attributes = [
    'data-legacy-thread-id',
    'data-thread-id',
    'data-legacy-message-id',
    'data-message-id',
  ];
  for (const attribute of attributes) {
    for (const el of document.querySelectorAll('[' + attribute + ']')) {
      const value = (el.getAttribute(attribute) || '').trim();
      if (isThreadId(value)) return value;
    }
  }

  for (const a of document.querySelectorAll('a[href]')) {
    const id = threadIdFromUrl(a.href);
    if (id) return id;
  }

  return null;
})()`;

/**
 * The ids an open thread carries, as source the account view can evaluate.
 *
 * Gmail resolves the legacy id a notification or deep link names and rewrites
 * the hash to its canonical form, so the URL alone stops naming the thread the
 * banner was posted for. The rendered conversation still carries the legacy
 * thread and message ids on its container, and its heading carries the
 * canonical permalink reference, so reading all of them lets a banner be matched
 * whichever form the route used without mistaking an inbox row for the thread.
 */
export const OPEN_THREAD_ID_PROBE = `(() => {
  const heading =
    document.querySelector('h2[data-thread-perm-id]') ||
    Array.from(document.querySelectorAll('[data-legacy-thread-id], [data-legacy-message-id]')).find(
      (el) => el.querySelector('h2'),
    );
  if (!heading) return [];

  const ids = new Set();
  const add = (value) => {
    if (typeof value === 'string' && value.trim()) ids.add(value.trim());
  };
  const attributes = [
    'data-thread-perm-id',
    'data-legacy-thread-id',
    'data-legacy-message-id',
    'data-thread-id',
    'data-message-id',
  ];
  for (const attribute of attributes) add(heading.getAttribute(attribute));
  let el = heading.parentElement;
  while (el && el !== document.documentElement) {
    for (const attribute of attributes) add(el.getAttribute && el.getAttribute(attribute));
    el = el.parentElement;
  }
  return [...ids];
})()`;
