/**
 * protocol-links.ts
 *
 * The one thing `magimail://` launch links are read for before the window exists:
 * the account they name, so a cold launch builds its first view for the account the
 * link targets. See `docs/shared/deep-links.md`.
 */

import {
  googleSchemeDeepLink,
  parseAccountId,
  type AccountId,
  type DeepLinkFailureKeys,
} from '@magic-apps/core';
import { createLogger, redactUrl } from '@magic-apps/core/logger';

const log = createLogger('ProtocolLinks');

export const MAGIMAIL_PROTOCOL = 'magimail';

/**
 * The wording of the dialog a link earns when it named a thread that would not open.
 *
 * `deepLinkFailureReport` in `@magic-apps/core` decides whether a failure earns it; this is only
 * what the dialog says. It lives here rather than in `main.ts` so the catalogue test can reach it
 * without booting the app.
 */
export const DEEP_LINK_FAILURE_KEYS: DeepLinkFailureKeys = {
  title: 'dialog.deepLinkFailed.title',
  message: 'dialog.deepLinkFailed.threadMessage',
  detail: 'dialog.deepLinkFailed.threadDetail',
  dismiss: 'dialog.ok',
};

/** Gmail's own scheme, which its iOS app declares and which a shared link carries. */
export const GOOGLE_GMAIL_PROTOCOL = 'googlegmail';

/**
 * An incoming link as the `magimail://` link that opens the same thing.
 *
 * A `googlegmail://` link is converted to our own route, and every other URL passes through.
 * Invalid links are dropped.
 */
export function incomingLink(rawUrl: string): string {
  const mapped = googleSchemeDeepLink(rawUrl);
  if (mapped?.scheme === MAGIMAIL_PROTOCOL) return mapped.deepLink;
  if (!mapped && rawUrl.startsWith(`${GOOGLE_GMAIL_PROTOCOL}://`)) {
    log.warn(`Dropping a googlegmail link with no matching route: ${redactUrl(rawUrl)}`);
  }
  return rawUrl;
}

/** Whether an argv entry is a link this app answers, on either of its schemes. */
export function isIncomingLinkArg(arg: string): boolean {
  return (
    arg.startsWith(`${MAGIMAIL_PROTOCOL}://`) ||
    arg.startsWith(`${GOOGLE_GMAIL_PROTOCOL}://`) ||
    arg.startsWith('mailto:')
  );
}

/**
 * Whether a compose link carries anything the draft would be built from.
 *
 * `to`, `cc`, `bcc`, `su`/`subject` and `body` are the fields Gmail's compose form takes. The rest
 * of a link's query, `account` and `popout` included, is not a field.
 */
export function composeLinkHasFields(searchParams: URLSearchParams): boolean {
  return ['to', 'cc', 'bcc', 'su', 'subject', 'body'].some((key) => {
    const value = searchParams.get(key);
    return Boolean(value && value.trim());
  });
}

/**
 * Whether a compose link opens its own window, and whether it overruled `popout` to do so.
 *
 * In-window compose is Gmail's own box and opens empty, so only the pop-out can be handed fields;
 * a link carrying them composes there whatever `popout` says. A blank compose follows the flag,
 * defaulting to the account's view.
 *
 * Pure so the rule is testable: it lives in the dispatch, which a suite cannot import.
 */
export function composePopoutPlan(searchParams: URLSearchParams): {
  popout: boolean;
  overrodeAccountView: boolean;
} {
  const carriesFields = composeLinkHasFields(searchParams);
  // Only an explicit `popout=0` is overruled. An omitted value is not a request for the account
  // view, so a link that never mentioned `popout` has nothing to overrule.
  const askedForPopout = searchParams.get('popout') === '1';
  const askedForAccountView = searchParams.get('popout') === '0';
  return {
    popout: carriesFields || askedForPopout,
    overrodeAccountView: carriesFields && askedForAccountView,
  };
}

/**
 * Reads `popout`: `1` means a window and `0` the account's view. Anything else is
 * unrecognised, so the caller logs it and uses the route default.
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
export function accountIdFromLink(rawUrl: string): AccountId | undefined {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== `${MAGIMAIL_PROTOCOL}:`) return undefined;
    const raw = url.searchParams.get('account');
    if (raw === null) return undefined;
    const accountId = parseAccountId(raw);
    if (!accountId) log.warn('Ignoring an invalid account id on a magimail launch link');
    return accountId;
  } catch {
    return undefined;
  }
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
