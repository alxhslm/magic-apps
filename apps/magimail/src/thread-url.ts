/**
 * Whether a Gmail address names a thread, and whether a bare value is one of its
 * permalink references.
 *
 * Gmail writes a thread's id three ways, and all three appear in the route under the
 * mailbox it was opened from: legacy hex (`#inbox/18fa24b91ac051`), an opaque id
 * (`#inbox/FMfcgz…`), and its own permalink reference (`#inbox/thread-f:<decimal>`).
 * The reference also stands alone as the whole hash, which is where a copied permalink
 * lands. Every thread action gates on this, so it lives in one place: a second copy
 * that knew only two of the three forms is what let a permalink disable Copy Link.
 */

const MAILBOXES = 'inbox|all|sent|starred|snoozed|trash|spam|drafts|imp|chats|section_default';

/** A canonical permalink reference, which Gmail writes where a plain thread id would go. */
const REFERENCE = 'thread-[fa]:[a-zA-Z0-9_-]+';

/** A page of a list, not a thread, and long enough to pass the length test below. */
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
 * Whether the URL is a thread route.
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

    // Labels and search carry the thread after the query or the label's own segments,
    // so only the last one can be the thread.
    const parts = cleanHash.split('/');
    const prefix = parts[0].toLowerCase();
    if (prefix !== 'label' && prefix !== 'search' && prefix !== 'advanced-search') return false;
    if (parts.length < 3) return false;
    return isThreadIdSegment(parts[parts.length - 1]);
  } catch {
    return false;
  }
}

/** An id in a hash segment Gmail was not asked to validate for us. */
function isThreadIdSegment(segment: string): boolean {
  if (/^p\d+$/i.test(segment)) return false;
  if (REFERENCE_ONLY.test(segment)) return true;
  return /^[0-9a-fA-F]{12,}$/.test(segment) || /^FMfcg/i.test(segment) || segment.length >= 10;
}
