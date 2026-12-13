/**
 * Whether a Gmail address names a thread, which thread id it names, and whether a bare
 * value is one of its permalink references.
 *
 * Gmail writes a thread's id three ways, and all three appear in the route under the
 * mailbox it was opened from: legacy hex (`#inbox/18fa24b91ac051`), an opaque id
 * (`#inbox/FMfcgz…`), and its own permalink reference (`#inbox/thread-f:<decimal>`).
 * The reference also stands alone as the whole hash, which is where a copied permalink
 * lands. Every thread action asks these questions, so they live in one module: a second
 * copy that knew only two of the three forms is what let a permalink disable Copy Link.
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
 * A permalink reference comes back whole. It is the id Gmail's own routes accept, so unwrapping
 * it here would mean every caller rebuilding the form it arrived in.
 */
export function extractThreadIdFromUrl(url: string): string | null {
  if (!url) return null;
  try {
    const urlObj = new URL(url);

    const thParam = urlObj.searchParams.get('th') || urlObj.searchParams.get('permthid');
    if (thParam && thParam.trim().length >= 10) return thParam.trim();

    const cleanHash = urlObj.hash.replace(/^#/, '').split('?')[0];
    if (!cleanHash) return null;
    if (isThreadReference(cleanHash)) return cleanHash;

    const parts = cleanHash.split('/');
    if (parts.length < 2) return null;
    const lastPart = parts[parts.length - 1];
    return isThreadId(lastPart) ? lastPart : null;
  } catch {
    return null;
  }
}

/**
 * Whether a hash segment is a thread id.
 *
 * Three tests because Gmail spells the id three ways. The length test is the one that carries
 * the opaque ids, which are long and have no fixed prefix; the other two are here so a short
 * legacy id and a reference are recognised on their own shape rather than on their length.
 */
function isThreadId(segment: string): boolean {
  if (!segment || /^p\d+$/i.test(segment)) return false;
  if (isThreadReference(segment)) return true;
  if (/^(?:FMfcg|KtbxL)/i.test(segment)) return true;
  return /^[0-9a-fA-F]{10,}$/.test(segment) || segment.length >= 10;
}
