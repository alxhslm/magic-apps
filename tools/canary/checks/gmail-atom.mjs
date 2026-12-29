/**
 * gmail-atom.mjs
 *
 * The fetch and the checks of the Gmail Atom feed canary: it asks a signed-in `mail.google.com`
 * page for `/mail/feed/atom`, which Google answers same-origin only, and reads the answer through
 * Magimail's production poller, loaded out of `apps/magimail/dist/atom-poller.js`. The rows pin
 * the parser's reading of the feed, its full count and modified stamp, and each unread entry's
 * message id, thread id mapping and fields. It drives the poller's pure exports rather than an
 * `AtomFeedPoller`, so it writes no state file and tracks no seen ids.
 *
 * The privacy properties hold for every driver. The feed stays in memory, nothing is written to
 * disk, and no message content is printed: only counts, array lengths and field shapes leave this
 * module.
 */

import { createRequire } from 'node:module';
import { fileURLToPath, URL } from 'node:url';
import {
  DEFAULT_CDP_PORT,
  connectToPage,
  reportResults,
  sendCdp,
  withElectronStubbed,
} from './calendar-sync.mjs';

const require = createRequire(import.meta.url);

const noop = () => {};

/** The page host the feed has to be asked from, since Google answers it same-origin only. */
export const ATOM_PAGE_HOST = 'mail.google.com';

/** The feed's path on that host, the same one the app's poller asks for. */
export const ATOM_FEED_PATH = '/mail/feed/atom';

// ---------------------------------------------------------------------------
// Request
// ---------------------------------------------------------------------------

/**
 * The in-page expression that asks Gmail for the Atom feed.
 *
 * The fetch runs inside the signed-in mail page so it carries that page's cookies and stays
 * same-origin. Asking from a calendar.google.com page instead fails on CORS, which is why the
 * transport attaches to a page on the mail host and the path is relative to it.
 */
export function buildFetchExpression() {
  return `(async () => {
  try {
    const res = await window.fetch(${JSON.stringify(ATOM_FEED_PATH)}, {
      method: 'GET',
      headers: { Accept: 'application/atom+xml, application/xml;q=0.9, */*;q=0.8' },
      cache: 'no-store',
      credentials: 'include'
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, text };
  } catch (err) {
    return { ok: false, status: 0, error: String(err) };
  }
})()`;
}

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

/**
 * A transport that asks the signed-in mail page for the Atom feed over CDP.
 *
 * It resolves to the page's answer, whose `text` is the whole body and stays in memory, or to a
 * `transportError` meaning the request never reached Google. `endpoint` is any CDP base URL and
 * defaults to `http://127.0.0.1:<port>`; `targetMatch` narrows the page to one whose title
 * contains it; `unreachableHelp` is the driver's own wording for what to start when nothing
 * answers. `connector` replaces `connectToPage` for a driver whose browser is not reached over a
 * local endpoint.
 */
export function createAtomTransport({
  port = DEFAULT_CDP_PORT,
  endpoint = '',
  targetMatch = '',
  unreachableHelp = [],
  connector = connectToPage,
} = {}) {
  const base = endpoint || `http://127.0.0.1:${port}`;
  // A driver that names a port is answered in those terms; one that names an endpoint is answered
  // with the whole host it reached.
  const where = endpoint ? new URL(base).host : `port ${port}`;

  return async function fetchViaCdp({ log = noop, logError = noop } = {}) {
    const page = await connector({
      endpoint: base,
      where,
      pageHost: ATOM_PAGE_HOST,
      noTargetReason: 'no-mail-target',
      targetMatch,
      unreachableHelp,
      log,
      logError,
    });
    if (page.transportError) {
      return { ok: false, status: 0, transportError: page.transportError };
    }
    const { ws } = page;

    try {
      log('  Querying Gmail Atom feed...');
      const fetchRes = await sendCdp(ws, 'Runtime.evaluate', {
        expression: buildFetchExpression(),
        returnByValue: true,
        awaitPromise: true,
      });

      if (fetchRes?.result?.exceptionDetails) {
        const exc = fetchRes.result.exceptionDetails;
        logError(`✗ In-page fetch exception: ${exc.exception?.description || exc.text}`);
      }

      const result = fetchRes?.result?.result?.value || fetchRes?.result?.value;
      if (!result) {
        throw new Error('the page answered the fetch evaluation with nothing');
      }
      return result;
    } catch (err) {
      logError(`✗ The CDP evaluation on ${page.host} did not complete: ${err.message}`);
      return { ok: false, status: 0, transportError: 'cdp-socket' };
    } finally {
      ws.close();
    }
  };
}

// ---------------------------------------------------------------------------
// Loading the production parser
// ---------------------------------------------------------------------------

/**
 * Loads Magimail's production Atom poller out of its build.
 *
 * The parser is the thing being checked, so the canary has to use the build that ships rather
 * than a copy of its rules.
 */
export function loadAtomPoller() {
  try {
    return withElectronStubbed(() =>
      require(
        fileURLToPath(new URL('../../../apps/magimail/dist/atom-poller.js', import.meta.url)),
      ),
    );
  } catch (err) {
    throw new Error(
      [
        '✗ Cannot load the Atom poller from apps/magimail/dist/atom-poller.js',
        '  Build the app first: pnpm --filter magimail run build',
        `  ${err.message}`,
      ].join('\n'),
      { cause: err },
    );
  }
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

/** An HTML answer rather than a feed: what Gmail serves a request it will not treat as a feed. */
function looksLikeHtml(text) {
  return /<html[\s>]/i.test(text);
}

/**
 * The message id an entry's link names, as Gmail writes it in the query string.
 *
 * Read with the URL parser rather than the poller's own extraction, because the point is to agree
 * with it: the link is the second source of the message's identity in the feed.
 */
function linkedMessageId(link) {
  try {
    const url = new URL(link);
    return url.searchParams.get('message_id') || url.searchParams.get('th') || '';
  } catch {
    return '';
  }
}

function errorsDetail(errors) {
  return `${errors.length} error(s):\n      - ${errors.slice(0, 3).join('\n      - ')}`;
}

/**
 * Runs the Atom check and reports what it found.
 *
 * Returns rather than exits, so a driver decides what the outcome means. The result is
 * `{ exitCode, checks, reason }`: `checks` is one `{ name, status, detail }` per check, no one of
 * which carries message content, and `reason` names the state the run ended in so a caller can
 * tell a changed feed from an expired session without reading the log.
 *
 * `exitCode` is 0 when every check passed, 1 when a check failed or the feed answer could not be
 * read, and 2 when the run never reached a signed-in session, which is not a feed-shape verdict.
 *
 * `poller` is the module `loadAtomPoller` returns; `transport` is the CDP transport above, or any
 * function of the same shape. `authHelp` is the driver's wording for the expired-session line,
 * left out by default because only the driver knows where its account signs in.
 */
export async function runAtomCanary({
  transport,
  poller,
  log = noop,
  logError = noop,
  authHelp = {},
}) {
  const { parseAtomXml, toGmailUrlId, messageArrivedAt } = poller;

  const fetchResult = await transport({ log, logError });

  if (fetchResult.transportError) {
    return { exitCode: 2, checks: [], reason: fetchResult.transportError };
  }

  const rawText = typeof fetchResult.text === 'string' ? fetchResult.text : '';

  // A signed-out request comes back as HTTP 401 or as Google's sign-in page. The poller reports
  // both as `auth_required`; neither says anything about the feed's shape.
  if (fetchResult.status === 401 || /ServiceLogin/i.test(rawText)) {
    logError('\n✗ [AUTH EXPIRED] Session expired or unauthenticated (HTTP 401).');
    if (authHelp.signedOut) logError(authHelp.signedOut);
    return { exitCode: 2, checks: [], reason: 'auth-expired' };
  }

  if (!fetchResult.ok) {
    logError(
      `\n✗ [HTTP ERROR] Fetch returned HTTP ${fetchResult.status}: ${fetchResult.error || ''}`,
    );
    return { exitCode: 1, checks: [], reason: 'http-error' };
  }

  let parsed;
  let parseError = null;
  try {
    parsed = parseAtomXml(rawText);
  } catch (err) {
    parseError = err;
  }

  const fullCount = parsed?.fullCount ?? null;
  const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];

  // A policy page and a sign-in page are both HTML with no feed in them, and the poller reads both
  // as `auth_required`. A body with no `<fullcount>` that is not HTML is a changed feed instead.
  if (!parseError && fullCount === null && looksLikeHtml(rawText)) {
    logError('\n✗ [AUTH EXPIRED] Gmail answered with an HTML page instead of the Atom feed.');
    if (authHelp.signedOut) logError(authHelp.signedOut);
    return { exitCode: 2, checks: [], reason: 'auth-expired' };
  }

  log('\n--- Gmail Atom Feed Verification ---');
  const checks = [];

  if (parseError) {
    checks.push({
      name: 'Production Parser',
      status: 'fail',
      detail: `parseAtomXml threw: ${parseError.message}`,
    });
    reportResults(checks, log);
    return { exitCode: 1, checks, reason: 'failed' };
  }

  checks.push({
    name: 'Production Parser',
    status: 'pass',
    detail: `parseAtomXml read ${entries.length} entry(s) and ${
      fullCount === null ? 'no fullcount' : `fullcount ${fullCount}`
    }`,
  });

  const hasFullCount =
    typeof fullCount === 'number' && Number.isInteger(fullCount) && fullCount >= 0;
  checks.push({
    name: 'Full Count',
    status: hasFullCount ? 'pass' : 'fail',
    detail: hasFullCount
      ? `fullcount is a non-negative whole number (${fullCount})`
      : 'the feed carries no readable <fullcount>',
  });

  const feedModified = parsed.feedModified;
  const feedModifiedMs = feedModified ? Date.parse(feedModified) : NaN;
  checks.push({
    name: 'Feed Modified',
    status: !feedModified ? 'skip' : Number.isFinite(feedModifiedMs) ? 'pass' : 'fail',
    detail: !feedModified
      ? 'the feed root carries no <modified>; the poller falls back to the response Date'
      : Number.isFinite(feedModifiedMs)
        ? 'the feed root <modified> reads as a timestamp'
        : 'the feed root <modified> is not a timestamp',
  });

  checks.push({
    name: 'Entries',
    status: entries.length > 0 ? 'pass' : 'skip',
    detail:
      entries.length > 0
        ? `read ${entries.length} entry(s) from the feed`
        : 'the feed lists no unread mail; the burner inbox is empty',
  });

  const idErrors = [];
  const mappingErrors = [];
  const fieldErrors = [];

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];

    if (typeof entry.id !== 'string' || entry.id.length === 0) {
      idErrors.push(`entry ${i} resolves no message id`);
    }

    // The feed's link names the message, and the poller keeps `id` as the feed's own identity and
    // `threadId` in the hex form Gmail's URLs use.
    const linked = linkedMessageId(entry.link);
    if (linked && linked !== entry.id) {
      mappingErrors.push(`entry ${i} link names a different message id than the one it parsed to`);
    }
    if (
      typeof entry.threadId !== 'string' ||
      entry.threadId.length === 0 ||
      entry.threadId !== toGmailUrlId(entry.id)
    ) {
      mappingErrors.push(`entry ${i} threadId is not the Gmail URL form of its id`);
    }

    const wrongFields = [];
    for (const field of ['from', 'subject', 'snippet']) {
      if (typeof entry[field] !== 'string') wrongFields.push(field);
    }
    if (typeof entry.link !== 'string' || !entry.link.startsWith('https://mail.google.com/')) {
      wrongFields.push('link');
    }
    if (messageArrivedAt(entry) === null) wrongFields.push('issued/modified timestamp');
    if (wrongFields.length > 0) {
      fieldErrors.push(`entry ${i} unexpected ${wrongFields.join(', ')}`);
    }
  }

  checks.push({
    name: 'Message ID',
    status: entries.length === 0 ? 'skip' : idErrors.length > 0 ? 'fail' : 'pass',
    detail:
      entries.length === 0
        ? 'no entries to read message ids from'
        : idErrors.length > 0
          ? errorsDetail(idErrors)
          : `resolved a message id for each of ${entries.length} entry(s)`,
  });

  checks.push({
    name: 'Thread ID Mapping',
    status: entries.length === 0 ? 'skip' : mappingErrors.length > 0 ? 'fail' : 'pass',
    detail:
      entries.length === 0
        ? 'no entries to map ids from'
        : mappingErrors.length > 0
          ? errorsDetail(mappingErrors)
          : `mapped ${entries.length} entry(s) onto Gmail URL ids that match their feed ids`,
  });

  checks.push({
    name: 'Entry Fields',
    status: entries.length === 0 ? 'skip' : fieldErrors.length > 0 ? 'fail' : 'pass',
    detail:
      entries.length === 0
        ? 'no entries to check fields on'
        : fieldErrors.length > 0
          ? errorsDetail(fieldErrors)
          : `verified the field types and arrival time of ${entries.length} entry(s)`,
  });

  reportResults(checks, log);

  const failedCount = checks.filter((c) => c.status === 'fail').length;
  if (failedCount > 0) {
    log(`\nCANARY FAILED: ${failedCount} structural check(s) reported failure.`);
    return { exitCode: 1, checks, reason: 'failed' };
  }

  log('\n✓ CANARY PASSED: Gmail Atom feed is up to date and matches the production poller.');
  return { exitCode: 0, checks, reason: 'passed' };
}
