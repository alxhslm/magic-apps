/**
 * calendar-tasks.mjs
 *
 * The check of Magical's Google Tasks read. Tasks are not on the calendar feed: `TasksPoller`
 * asks the Tasks Sync RPC under `calendar.google.com`'s origin, signing the request with a
 * SAPISIDHASH over the session's `SAPISID` cookie, the account's Gaia ID and the page's API key.
 * This check drives that poller with its requests made inside the signed-in calendar page, so the
 * signed request the app sends is the one Google answers.
 *
 * The cookie value is the account's session. It is read over CDP into a local variable, handed
 * straight to the request that signs with it, and never printed, written to disk or put in an
 * error message. Nothing this module prints carries a task title either: only counts and header
 * names leave it.
 */

import { pageResponse, reportResults } from './calendar-sync.mjs';

const noop = () => {};

/** The page host the signed request has to be made from, so its cookies and origin are the account's. */
export const TASKS_PAGE_HOST = 'calendar.google.com';

/** The origin the SAPISIDHASH is signed over, as the app signs it. */
export const TASKS_ORIGIN = 'https://calendar.google.com';

/**
 * The bookkeeping the poller's own headers are read for.
 *
 * The headers carry the signed hash, which is a credential: what a check can say about them
 * without holding one is which of them the request carried and that the hash is spelled the way
 * the RPC expects. No header value is returned from here.
 */
export function inspectRequestHeaders(headers = {}) {
  const read = (name) => {
    const key = Object.keys(headers).find((held) => held.toLowerCase() === name);
    return key === undefined ? null : headers[key];
  };
  const authorization = read('authorization');
  return {
    authorizationScheme:
      typeof authorization === 'string' ? authorization.trim().split(' ')[0] || null : null,
    contentType: typeof read('content-type') === 'string' ? read('content-type') : null,
    originMatches: read('origin') === TASKS_ORIGIN,
    hasAuthUser: Boolean(read('x-goog-authuser')),
    hasUserAgent: Boolean(read('x-user-agent')),
    hasApiKey: Boolean(read('x-goog-api-key')),
  };
}

/**
 * The read of the page's Gaia ID and API key.
 *
 * Mirrors `extractGaiaId` and `extractGoogleApiKey` in `apps/magical/src/lib/calendar-list.ts`: the
 * Gaia ID sits at position 52 of `initialdata` (or beside the account's address at `[0][1]`), and
 * the API key is the one `AIza…` value in the page's own configuration. It runs in the page
 * because `initialdata` carries the account's address and everything else about it, which this
 * check has no business pulling into the process.
 */
export const TASKS_DISCOVERY_EXPRESSION = `(() => {
  const initialdata = document.getElementById('initialdata')?.textContent || '';
  let gaiaId = null;
  try {
    const parsed = JSON.parse(initialdata);
    for (const candidate of [parsed?.[52], parsed?.[0]?.[1]]) {
      if (typeof candidate === 'string' && /^\\d+$/.test(candidate)) {
        gaiaId = candidate;
        break;
      }
    }
  } catch {}
  const config = document.querySelector('script[data-id="_gd"]')?.textContent || '';
  const apiKey = (config + initialdata).match(/AIza[0-9A-Za-z_-]{35}/)?.[0] || null;
  return { gaiaId, apiKey };
})()`;

/** Why a run ended, by the failure the poller's own error classes name. */
const REASON_BY_ERROR = {
  TasksSessionExpiredError: { reason: 'auth-expired', label: 'AUTH EXPIRED' },
  TasksRefusedError: { reason: 'restricted', label: 'RESTRICTED' },
  TasksRateLimitedError: { reason: 'rate-limited', label: 'RATE LIMITED' },
  TasksNetworkError: { reason: 'transport-error', label: 'TRANSPORT' },
};

const REASON_HELP = {
  'auth-expired':
    'The session’s SAPISID cookie is missing or Google answered 401. Sign in again in the browser the check attached to.',
  restricted: 'Google refused the Tasks Sync RPC for this account, so no answer can be judged.',
  'rate-limited': 'Google rate-limited the Tasks Sync RPC, so this run cannot judge the answer.',
  'transport-error': 'The request never reached Google, so this run cannot judge the answer.',
};

/**
 * Reads the session's `SAPISID` cookie over CDP.
 *
 * The value is the account's session credential. It is returned to the caller and nowhere else:
 * no log line, no error message, no disk. `Storage.getCookies` answers with the whole jar, so only
 * the one cookie is taken out of it and the rest is dropped with the answer.
 */
async function readSapisid({ session, log, logError }) {
  const asked = await session.send('Storage.getCookies', {}, { log, logError });
  if (asked.transportError) return { transportError: asked.transportError };

  const cookies = asked.result.cookies;
  if (!Array.isArray(cookies)) {
    logError('✗ The page answered the cookie read with nothing');
    return { transportError: 'cdp-socket' };
  }
  const held = cookies.find(
    (cookie) => cookie.name === 'SAPISID' && typeof cookie.value === 'string' && cookie.value,
  );
  return { sapisid: held ? held.value : null };
}

/**
 * Runs the Tasks check and reports what it found.
 *
 * Returns `{ exitCode, checks, reason }`, the same shape the other checks return. `tasks` is the
 * module `loadMagicalEntry('tasks-poller')` returns, whose own `TasksPoller` is driven here; `session` is a
 * on the signed-in calendar page, which belongs to the caller to close. A run that cannot read a
 * Gaia ID fails rather than reporting an account with no tasks, because an empty read and a page
 * this build can no longer read look identical in the poller's answer.
 */
export async function runTasksCanary({ session, tasks: tasksModule, log = noop, logError = noop }) {
  const { TasksPoller } = tasksModule;

  log('\n--- Google Tasks Sync ---');

  const discovered = await session.send(
    'Runtime.evaluate',
    { expression: TASKS_DISCOVERY_EXPRESSION, returnByValue: true, awaitPromise: true },
    { log, logError },
  );
  if (discovered.transportError) {
    return { exitCode: 2, checks: [], reason: discovered.transportError };
  }
  const found = discovered.result.result?.value ?? {};
  const gaiaId = typeof found.gaiaId === 'string' && found.gaiaId ? found.gaiaId : null;
  const apiKey = typeof found.apiKey === 'string' && found.apiKey ? found.apiKey : null;

  if (!gaiaId) {
    const checks = [
      {
        name: 'Page Identity',
        status: 'fail',
        detail:
          'the calendar page carries no Gaia ID in initialdata, so no Tasks read can be keyed',
      },
    ];
    reportResults(checks, log);
    log('\nCANARY FAILED: 1 structural check(s) reported failure.');
    return { exitCode: 1, checks, reason: 'failed' };
  }

  const cookie = await readSapisid({ session, log, logError });
  if (cookie.transportError) {
    return { exitCode: 2, checks: [], reason: cookie.transportError };
  }
  if (!cookie.sapisid) {
    logError(`\n✗ [AUTH EXPIRED] ${REASON_HELP['auth-expired']}`);
    return { exitCode: 2, checks: [], reason: 'auth-expired' };
  }

  log('  Asking the poller for the account’s tasks...');

  let sent = null;
  let pageFailure = null;

  const fetchImpl = async (url, init) => {
    sent = { url, headers: inspectRequestHeaders(init.headers ?? {}) };
    const answer = await session.fetch({
      url,
      method: init.method ?? 'POST',
      headers: init.headers ?? {},
      body: init.body,
      log,
      logError,
    });
    if (answer.transportError) {
      pageFailure = answer.transportError;
      throw new Error('the signed-in page could not answer the request');
    }
    if (!answer.status) {
      pageFailure = 'transport-error';
      throw new Error(`the page fetch failed: ${answer.error ?? 'no status'}`);
    }
    return pageResponse(answer);
  };

  const poller = new TasksPoller({
    id: 'canary',
    accountId: 'canary',
    partition: 'persist:canary',
    gaiaId,
    apiKey: apiKey ?? undefined,
    fetchImpl,
    // The cookie never leaves this call: the poller signs one request with it and keeps nothing.
    getSapisidImpl: async () => cookie.sapisid,
  });

  let result = null;
  let failure = null;
  try {
    result = await poller.fetchTasks();
  } catch (err) {
    failure = err;
  }

  if (pageFailure) return { exitCode: 2, checks: [], reason: pageFailure };

  if (failure) {
    const reported = REASON_BY_ERROR[failure.name];
    if (reported) {
      logError(`\n✗ [${reported.label}] ${REASON_HELP[reported.reason]}`);
      logError(`  ${failure.name}: ${failure.message}`);
      return { exitCode: 2, checks: [], reason: reported.reason };
    }
  }

  const checks = [];

  const headerErrors = [];
  const headers = sent?.headers;
  if (!headers) {
    headerErrors.push('the poller sent no request this check could read');
  } else {
    if (headers.authorizationScheme !== 'SAPISIDHASH') {
      headerErrors.push('no SAPISIDHASH authorization header');
    }
    if (!headers.originMatches) headerErrors.push('no calendar.google.com Origin header');
    if (!headers.hasAuthUser) headerErrors.push('no X-Goog-AuthUser header');
    if (!headers.hasUserAgent) headerErrors.push('no X-User-Agent header');
    if (headers.contentType !== 'application/json+protobuf') {
      headerErrors.push(`Content-Type is ${headers.contentType ?? 'absent'}`);
    }
  }
  checks.push({
    name: 'Signed Request',
    status: headerErrors.length > 0 ? 'fail' : 'pass',
    detail:
      headerErrors.length > 0
        ? `${headerErrors.length} header(s) missing:\n      - ${headerErrors.slice(0, 3).join('\n      - ')}`
        : 'the request carried a SAPISIDHASH signature over the calendar origin, the account index and a user agent',
  });

  checks.push({
    name: 'Page API Key',
    status: !headers ? 'skip' : !apiKey ? 'skip' : headers.hasApiKey ? 'pass' : 'fail',
    detail: !apiKey
      ? 'the calendar page carries no API key, so the request was signed without one'
      : headers?.hasApiKey
        ? `the page’s API key was sent with the request (${apiKey.length} chars)`
        : 'the page carries an API key that the request did not send',
  });

  checks.push({
    name: 'Tasks Sync',
    status: failure ? 'fail' : 'pass',
    detail: failure
      ? `the Tasks read was not usable: ${failure.name}: ${failure.message}`
      : `Google answered the signed request and the decoder read it`,
  });

  const entries = result ? [...result.tasksById.values()] : [];
  checks.push({
    name: 'Account Tasks',
    status: failure ? 'skip' : entries.length > 0 ? 'pass' : 'skip',
    detail:
      entries.length > 0
        ? `read ${entries.length} task(s) the account holds`
        : 'the test account holds no tasks (add one in Google Tasks to exercise the decoder)',
  });

  const bound = entries.filter((entry) => entry.calendarEventId).length;
  checks.push({
    name: 'Calendar Bindings',
    status: failure || entries.length === 0 ? 'skip' : bound > 0 ? 'pass' : 'skip',
    detail:
      bound > 0
        ? `${bound} of ${entries.length} task(s) are drawn on the calendar under an event id`
        : 'no task in this account is drawn on the calendar (give a task a time of day to test)',
  });

  const occurrences = result?.occurrences?.length ?? 0;
  checks.push({
    name: 'Recurring Occurrences',
    status: failure ? 'skip' : occurrences > 0 ? 'pass' : 'skip',
    detail:
      occurrences > 0
        ? `read ${occurrences} occurrence(s) of recurring tasks`
        : 'no recurring task occurrence in this account (make a task repeat to test)',
  });

  reportResults(checks, log);

  const failedCount = checks.filter((check) => check.status === 'fail').length;
  if (failedCount > 0) {
    log(`\nCANARY FAILED: ${failedCount} structural check(s) reported failure.`);
    return { exitCode: 1, checks, reason: 'failed' };
  }

  log('\n✓ CANARY PASSED: the signed Tasks Sync request is still accepted and decoded.');
  return { exitCode: 0, checks, reason: 'passed' };
}
