/**
 * protocol-links.ts
 *
 * The one thing `magimail://` launch links are read for before the window exists:
 * the account they name, so a cold launch builds its first view for the account the
 * link targets. See `docs/shared/deep-links.md`.
 */

export const MAGIMAIL_PROTOCOL = 'magimail';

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
 * The account a `magimail://` link names, if any.
 *
 * Every route (`thread`, `inbox`, `search`, `compose`, `share`) carries an
 * optional `account`. A link without one, or one that is not `magimail:`,
 * leaves the choice to the caller — a `mailto:` names no account at all.
 */
export function accountIdFromLink(rawUrl: string): string | undefined {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== `${MAGIMAIL_PROTOCOL}:`) return undefined;
    return url.searchParams.get('account') || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The Gmail conversation-popout URL for a thread.
 *
 * Gmail's Shift-click path opens `/popout?...th=#thread-f:<id>`, not the `#inbox/<id>`
 * hash. The hash route opens the full Gmail client with the thread selected; the popout
 * route is the conversation-only surface the detached window is for.
 *
 * Atom and the widget cache hand us the legacy 16-hex id, while Gmail's popout names the
 * same thread as the decimal half of `thread-f:`. Anything else keeps the hash route,
 * because there is no ref to build without Gmail's DOM.
 */
export function threadPopoutUrl(threadId: string): string {
  const legacy = /^[0-9a-f]{12,16}$/i.exec(threadId);
  if (!legacy) return `https://mail.google.com/mail/u/0/#inbox/${threadId}`;
  const ref = `#thread-f:${BigInt(`0x${legacy[0]}`).toString(10)}`;
  return `https://mail.google.com/mail/u/0/popout?search=inbox&th=${encodeURIComponent(ref)}&cvid=1`;
}

/**
 * The Gmail thread URL a cold-launch `magimail://thread/<id>` open link targets,
 * so the first view loads straight into the thread instead of loading the inbox first.
 */
export function initialThreadFromLink(
  rawUrl: string,
): { threadId: string; url: string } | undefined {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== `${MAGIMAIL_PROTOCOL}:` || url.hostname !== 'thread') return undefined;
    const action = url.searchParams.get('action') ?? 'open';
    if (action !== 'open') return undefined;
    // A popped-out thread is a window of its own, so the first view must not load it.
    if (parsePopout(url.searchParams.get('popout'), false).value) return undefined;
    const threadId = url.pathname.replace(/^\//, '');
    if (!threadId) return undefined;
    return {
      threadId,
      url: `https://mail.google.com/mail/u/0/#inbox/${threadId}`,
    };
  } catch {
    return undefined;
  }
}

/**
 * Whether a target URL points to a Gmail route that Magimail is built to render
 * inside an account's WebContentsView.
 *
 * Prevents `magimail://navigate?url=...` from loading arbitrary third-party URLs in
 * an authenticated session partition.
 */
export function isAllowedGmailNavigationUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'mail.google.com' || host === 'gmail.com' || host === 'www.gmail.com';
  } catch {
    return false;
  }
}
