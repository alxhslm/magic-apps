/**
 * gmail-categories.mjs
 *
 * The check of Gmail's category sub-feeds and the classification Magimail builds on them. The
 * Atom feed carries no label per entry, so the app asks each category's own sub-feed for the
 * unread messages in it and files every entry by which sub-feed named it; anything in none of them
 * is primary. This check asks the signed-in mail page for the main feed and each sub-feed the
 * poller asks for, reads them with the production parser, and runs the production resolver over
 * what came back.
 *
 * The privacy properties hold for every driver. The feeds stay in memory, nothing is written to
 * disk, and no message content is printed: counts, categories and field names leave this module.
 */

import { URL } from 'node:url';
import { DEFAULT_CDP_PORT, connectToPage, reportResults, sendCdp } from './calendar-sync.mjs';
import { ATOM_FEED_PATH, ATOM_PAGE_HOST } from './gmail-atom.mjs';

const noop = () => {};

/** The key the main feed's answer is filed under, beside the categories' own names. */
export const MAIN_FEED_KEY = 'main';

// ---------------------------------------------------------------------------
// Request
// ---------------------------------------------------------------------------

/**
 * The in-page expression that asks the mail page for several feeds at once.
 *
 * One evaluation for the whole set keeps the run to a single attach and a single round trip: the
 * feeds are small and independent, and asking for them together means a failure to reach the page
 * is reported once rather than once per category. Each answer carries the status and the body,
 * which stays in memory.
 */
export function buildCategoryFetchExpression(requests) {
  return `(async () => {
  const ask = async (url) => {
    try {
      const res = await window.fetch(url, {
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
  };
  const answers = {};
  await Promise.all(${JSON.stringify(requests)}.map(async (request) => {
    answers[request.key] = await ask(request.url);
  }));
  return answers;
})()`;
}

/**
 * A transport that asks the signed-in mail page for the main feed and each category sub-feed.
 *
 * `requests` is the list of `{ key, url }` to ask for, which the caller builds from the poller's
 * own sub-feed addresses. It resolves to one answer per key, or to a `transportError` meaning the
 * page never answered. `connector` replaces `connectToPage` for a driver whose browser is not
 * reached over a local endpoint.
 */
export function createCategoryTransport({
  port = DEFAULT_CDP_PORT,
  endpoint = '',
  targetMatch = '',
  unreachableHelp = [],
  connector = connectToPage,
} = {}) {
  const base = endpoint || `http://127.0.0.1:${port}`;
  const where = endpoint ? new URL(base).host : `port ${port}`;

  return async function fetchCategoriesViaCdp({ requests, log = noop, logError = noop } = {}) {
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
      log('  Querying Gmail category sub-feeds...');
      const fetchRes = await sendCdp(ws, 'Runtime.evaluate', {
        expression: buildCategoryFetchExpression(requests),
        returnByValue: true,
        awaitPromise: true,
      });

      if (fetchRes?.result?.exceptionDetails) {
        const exc = fetchRes.result.exceptionDetails;
        logError(`✗ In-page fetch exception: ${exc.exception?.description || exc.text}`);
      }

      const answers = fetchRes?.result?.result?.value || fetchRes?.result?.value;
      if (!answers) {
        throw new Error('the page answered the fetch evaluation with nothing');
      }
      return { answers };
    } catch (err) {
      logError(`✗ The CDP evaluation on ${page.host} did not complete: ${err.message}`);
      return { ok: false, status: 0, transportError: 'cdp-socket' };
    } finally {
      ws.close();
    }
  };
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

/** Whether Gmail answered with a page rather than a feed. */
function looksLikeHtml(text) {
  return /<html[\s>]/i.test(text);
}

/** The path a sub-feed URL names, in the spelling the app asks with. */
function feedPathOf(url) {
  try {
    return decodeURIComponent(new URL(url).pathname.split('/').pop() || '');
  } catch {
    return url;
  }
}

function titleOf(category) {
  return category.charAt(0).toUpperCase() + category.slice(1);
}

function errorsDetail(errors) {
  return `${errors.length} error(s):\n      - ${errors.slice(0, 3).join('\n      - ')}`;
}

/** The requests the run asks the page for: the main feed, then each category's sub-feed. */
export function categoryRequests(poller) {
  if (typeof poller.categoryFeedUrl !== 'function') {
    throw new Error(
      '✗ apps/magimail/dist/main/owners/mailbox/atom-poller.js carries no categoryFeedUrl: rebuild it with pnpm --filter magimail run build',
    );
  }
  return [
    { key: MAIN_FEED_KEY, url: ATOM_FEED_PATH },
    ...poller.LOOKUP_CATEGORIES.map((category) => ({
      key: category,
      url: poller.categoryFeedUrl(category),
    })),
  ];
}

/**
 * Runs the category check and reports what it found.
 *
 * Returns `{ exitCode, checks, reason }`, the same shape the other checks return. `poller` is the
 * module `loadAtomPoller` returns, which owns the sub-feed addresses, the parser and
 * `resolveMessageCategory`; `transport` is the transport above, or any function of the same shape.
 *
 * A category the inbox holds no unread mail in is skipped rather than passed, and the
 * classification is skipped when a sub-feed failed to answer exactly as the poller withholds it
 * then: a sub-feed that never answered comes back indistinguishable from an empty one.
 */
export async function runCategoriesCanary({
  transport,
  poller,
  log = noop,
  logError = noop,
  authHelp = {},
}) {
  const { parseAtomXml, toGmailUrlId, resolveMessageCategory, LOOKUP_CATEGORIES } = poller;
  const requests = categoryRequests(poller);

  const fetched = await transport({ requests, log, logError });
  if (fetched.transportError) {
    return { exitCode: 2, checks: [], reason: fetched.transportError };
  }

  const answers = fetched.answers ?? {};
  const main = answers[MAIN_FEED_KEY];

  // A signed-out session answers a 401 or Google's sign-in page, which the poller reports as
  // `auth_required` for the main feed and treats as an empty category for a sub-feed. Either is a
  // statement about the session rather than about any feed's shape.
  const signedOut = [main, ...LOOKUP_CATEGORIES.map((category) => answers[category])].some(
    (answer) =>
      answer?.status === 401 ||
      /ServiceLogin/i.test(typeof answer?.text === 'string' ? answer.text : ''),
  );
  if (signedOut) {
    logError('\n✗ [AUTH EXPIRED] Session expired or unauthenticated (HTTP 401).');
    if (authHelp.signedOut) logError(authHelp.signedOut);
    return { exitCode: 2, checks: [], reason: 'auth-expired' };
  }

  if (!main?.ok) {
    logError(`\n✗ [HTTP ERROR] Fetch returned HTTP ${main?.status ?? 0}: ${main?.error || ''}`);
    return { exitCode: 1, checks: [], reason: 'http-error' };
  }

  log('\n--- Gmail Category Sub-feeds ---');
  const checks = [];

  let mainParsed = null;
  let mainError = null;
  try {
    mainParsed = parseAtomXml(main.text ?? '');
  } catch (err) {
    mainError = err;
  }
  if (mainError) {
    checks.push({
      name: 'Main Feed',
      status: 'fail',
      detail: `parseAtomXml threw on the main feed: ${mainError.message}`,
    });
    reportResults(checks, log);
    log('\nCANARY FAILED: 1 structural check(s) reported failure.');
    return { exitCode: 1, checks, reason: 'failed' };
  }
  if (mainParsed?.fullCount === null && looksLikeHtml(main.text ?? '')) {
    logError('\n✗ [AUTH EXPIRED] Gmail answered the main feed with an HTML page.');
    if (authHelp.signedOut) logError(authHelp.signedOut);
    return { exitCode: 2, checks: [], reason: 'auth-expired' };
  }

  const mainEntries = Array.isArray(mainParsed?.entries) ? mainParsed.entries : [];

  // Each sub-feed is read with the production parser; what failed to answer or failed to parse is
  // named rather than counted as an empty category.
  const parsedByCategory = new Map();
  const subFeedErrors = [];
  for (const category of LOOKUP_CATEGORIES) {
    const answer = answers[category];
    if (!answer?.ok) {
      subFeedErrors.push(`${category} sub-feed answered ${answer?.status ?? 0}`);
      continue;
    }
    let parsed;
    try {
      parsed = parseAtomXml(answer.text ?? '');
    } catch (err) {
      subFeedErrors.push(`${category} sub-feed did not parse: ${err.message}`);
      continue;
    }
    const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
    if (typeof parsed?.fullCount !== 'number' || !Number.isInteger(parsed.fullCount)) {
      subFeedErrors.push(`${category} sub-feed carries no readable fullcount`);
      continue;
    }
    if (parsed.fullCount < entries.length) {
      subFeedErrors.push(
        `${category} sub-feed lists more entries (${entries.length}) than its fullcount (${parsed.fullCount})`,
      );
    }
    parsedByCategory.set(category, { parsed, entries });
  }

  checks.push({
    name: 'Category Sub-feeds',
    status: subFeedErrors.length > 0 ? 'fail' : 'pass',
    detail:
      subFeedErrors.length > 0
        ? errorsDetail(subFeedErrors)
        : `${parsedByCategory.size} of ${LOOKUP_CATEGORIES.length} category sub-feeds answered with a readable fullcount`,
  });

  for (const category of LOOKUP_CATEGORIES) {
    const entries = parsedByCategory.get(category)?.entries ?? [];
    const feed = feedPathOf(poller.categoryFeedUrl(category));
    checks.push({
      name: `Category: ${titleOf(category)}`,
      status: entries.length > 0 ? 'pass' : 'skip',
      detail:
        entries.length > 0
          ? `read ${entries.length} unread message(s) in ${feed}`
          : `the inbox holds no unread mail in ${feed}`,
    });
  }

  // The ids the sub-feeds carry are what the app files mail by, so they have to resolve and map
  // onto Gmail's URL form the way the main feed's do.
  const subFeedIds = new Map();
  const idErrors = [];
  let subFeedEntryCount = 0;
  for (const [category, { entries }] of parsedByCategory) {
    const ids = new Set();
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      subFeedEntryCount += 1;
      if (typeof entry.id !== 'string' || entry.id.length === 0) {
        idErrors.push(`${category} entry ${i} resolves no message id`);
        continue;
      }
      if (entry.threadId !== toGmailUrlId(entry.id)) {
        idErrors.push(`${category} entry ${i} threadId is not the Gmail URL form of its id`);
      }
      ids.add(entry.id);
    }
    subFeedIds.set(category, ids);
  }

  checks.push({
    name: 'Category Ids',
    status: subFeedEntryCount === 0 ? 'skip' : idErrors.length > 0 ? 'fail' : 'pass',
    detail:
      subFeedEntryCount === 0
        ? 'no category sub-feed lists an unread message to read ids from'
        : idErrors.length > 0
          ? errorsDetail(idErrors)
          : `resolved a message id and URL form for each of ${subFeedEntryCount} entry(s) across ${parsedByCategory.size} sub-feed(s)`,
  });

  // The app classifies only when every lookup sub-feed answered, so a run where one failed cannot
  // judge classification either.
  const canClassify = LOOKUP_CATEGORIES.every((category) => parsedByCategory.has(category));
  const counts = new Map([['primary', 0], ...LOOKUP_CATEGORIES.map((c) => [c, 0])]);
  const classErrors = [];
  if (canClassify) {
    for (const entry of mainEntries) {
      const resolved = resolveMessageCategory(entry.id, subFeedIds);
      if (!counts.has(resolved)) {
        classErrors.push('an entry resolved to a category the poller does not have');
        continue;
      }
      counts.set(resolved, counts.get(resolved) + 1);
    }
    // A message a sub-feed lists has to resolve to that sub-feed's category; if it does not, the
    // ids the two feeds carry no longer agree.
    for (const [category, ids] of subFeedIds) {
      for (const id of ids) {
        const resolved = resolveMessageCategory(id, subFeedIds);
        if (resolved !== category) {
          classErrors.push(`a message in the ${category} sub-feed resolved to ${resolved}`);
        }
      }
    }
  }

  const breakdown = [...counts.entries()].map(([name, count]) => `${name} ${count}`).join(', ');
  checks.push({
    name: 'Classification',
    status:
      !canClassify || mainEntries.length === 0 ? 'skip' : classErrors.length > 0 ? 'fail' : 'pass',
    detail: !canClassify
      ? 'a category sub-feed did not answer, so the poller would not classify this round either'
      : mainEntries.length === 0
        ? 'the main feed lists no unread message to classify'
        : classErrors.length > 0
          ? errorsDetail(classErrors)
          : `classified ${mainEntries.length} entry(s): ${breakdown}`,
  });

  reportResults(checks, log);

  const failedCount = checks.filter((check) => check.status === 'fail').length;
  if (failedCount > 0) {
    log(`\nCANARY FAILED: ${failedCount} structural check(s) reported failure.`);
    return { exitCode: 1, checks, reason: 'failed' };
  }

  log('\n✓ CANARY PASSED: the category sub-feeds still read and classify as production expects.');
  return { exitCode: 0, checks, reason: 'passed' };
}
