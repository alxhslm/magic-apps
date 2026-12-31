/**
 * calendar-poller.mjs
 *
 * The check of Magical's own calendar request. `calendar-sync.mjs` sends the canary's own body
 * and reads the answer with the production decoder; this check drives an actual `CalendarPoller`
 * from `apps/magical/dist/main/owners/calendar/calendar-poller.js` with a fetch that runs inside the signed-in page, so
 * the request the app sends — its own client label, its own capability block and the calendars it
 * asks for — is the request Google answers.
 *
 * The privacy properties hold for every driver. The answers stay in memory, nothing is written to
 * disk, and no event content is printed: only counts, field names, the client label the app sends
 * and the calendar count it asks for leave this module.
 */

import {
  DEFAULT_RANGE_DAYS,
  DISCOVERY_EXPRESSION,
  pageResponse,
  rangeOfDays,
  reportResults,
} from './calendar-sync.mjs';

const noop = () => {};

/** The page host the poller's request has to be made from, so the session is the account's own. */
export const POLLER_PAGE_HOST = 'calendar.google.com';

/** The poller's two RPCs, which are the ones this check watches go past. */
export const EVENT_RANGE_RPC = 'sync.prefetcheventrange';
export const SECONDARY_CALENDARS_RPC = 'secondarycalendars';

/**
 * The reason a run ends with, by the failure state the poller's own `classifyFailure` reports.
 *
 * A signed-out session, an administrator's block and a request that never reached Google all say
 * nothing about the wire format, so each keeps its own reason and exits 2. Only an answer Google
 * gave that the poller could not read is a check failing.
 */
const REASON_BY_FAILURE = {
  'signed-out': { reason: 'auth-expired', label: 'AUTH EXPIRED' },
  restricted: { reason: 'restricted', label: 'RESTRICTED' },
  offline: { reason: 'transport-error', label: 'TRANSPORT' },
};

/** The wording each non-judged outcome is reported with, since only the driver signs in. */
const FAILURE_HELP = {
  'signed-out':
    'Session expired or unauthenticated. Sign in again in the browser the check attached to.',
  restricted:
    'Google refused the calendar endpoints for this account, so no request can be judged.',
  offline: 'A request never reached Google, so the answer cannot be judged.',
};

/**
 * What the poller's own range request asks for, read back out of the body it sent.
 *
 * The body is the app's, not the canary's: this reads the shapes a drift would move — how many
 * calendars it names, the client build label it stamps, and the trailing capability block's
 * occurrence-schedule flag — and keeps no copy of it. Returns null for a body that is not the
 * poller's own `f.req` form.
 */
export function inspectRangeBody(body) {
  if (typeof body !== 'string' || !body.startsWith('f.req=')) return null;
  try {
    const payload = JSON.parse(decodeURIComponent(body.slice('f.req='.length)));
    const request = Array.isArray(payload) ? payload[0] : null;
    if (!Array.isArray(request)) return null;

    const calendarIds = Array.isArray(request[0]) ? request[0] : null;
    const client = Array.isArray(request[2]) ? request[2] : null;
    const flags = Array.isArray(request[3]) ? request[3] : null;
    return {
      calendarCount: calendarIds ? calendarIds.length : 0,
      clientLabel: typeof client?.[2] === 'string' && client[2] ? client[2] : null,
      occurrenceScheduleFlag: typeof flags?.[6] === 'number' ? flags[6] : null,
    };
  } catch {
    return null;
  }
}

/** Reads the account index and calendar ids off the page the way `calendar-sync.mjs` does. */
async function discoverAccount({ session, log, logError }) {
  const asked = await session.send(
    'Runtime.evaluate',
    { expression: DISCOVERY_EXPRESSION, returnByValue: true, awaitPromise: true },
    { log, logError },
  );
  if (asked.transportError) return { transportError: asked.transportError };

  const found = asked.result.result?.value;
  if (!found || !Array.isArray(found.ids)) {
    logError('✗ The calendar page answered the discovery read with nothing');
    return { transportError: 'cdp-socket' };
  }
  return found;
}

/**
 * Runs the poller check and reports what it found.
 *
 * Returns `{ exitCode, checks, reason }`, the same shape the other checks return: `checks` carries
 * no event content, and `reason` names the state the run ended in so a driver can tell a changed
 * wire format from a session that needs signing in.
 *
 * `poller` is the module `loadMagicalEntry('calendar-poller')` returns; `decoder` is Magical's decoder, whose
 * `parseSecondaryCalendarIds` reads the poller's `secondarycalendars` answer; `session` is a
 * session on the signed-in calendar page, whose `fetch` the poller's requests go through. The
 * session belongs to the caller, which closes it.
 *
 * The poller is driven without the account's address, so the canary never reads it: nothing here
 * depends on which row of an attendee list is the holder's own.
 */
export async function runCalendarPollerCanary({
  session,
  poller: pollerModule,
  decoder,
  rangeDays = DEFAULT_RANGE_DAYS,
  log = noop,
  logError = noop,
}) {
  const { CalendarPoller, classifyFailure } = pollerModule;

  log('\n--- Calendar Poller Live Request ---');

  const found = await discoverAccount({ session, log, logError });
  if (found.transportError) return { exitCode: 2, checks: [], reason: found.transportError };

  const accountIndex = found.accountIndex ?? 0;
  const calendarIds = found.ids.length > 0 ? found.ids : ['primary'];
  log(`  Account index: /u/${accountIndex}`);
  log(`  Asking the poller for ${calendarIds.length} discovered calendar(s)...`);

  let sentBody = null;
  let secondaryAnswer = null;
  let pageFailure = null;

  const fetchImpl = async (url, init) => {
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

    if (url.endsWith(`/${EVENT_RANGE_RPC}`)) sentBody = inspectRangeBody(init.body);
    if (url.endsWith(`/${SECONDARY_CALENDARS_RPC}`)) secondaryAnswer = answer;

    return pageResponse(answer);
  };

  const poller = new CalendarPoller({
    id: 'canary',
    accountId: 'canary',
    partition: 'persist:canary',
    calendarIds,
    accountIndex,
    fetchImpl,
  });

  const range = rangeOfDays(rangeDays);
  let events = null;
  let failure = null;
  try {
    events = await poller.events(range);
  } catch (err) {
    failure = err;
  }

  if (pageFailure) return { exitCode: 2, checks: [], reason: pageFailure };

  if (failure) {
    const kind = classifyFailure(failure);
    const reported = REASON_BY_FAILURE[kind];
    if (reported) {
      logError(`\n✗ [${reported.label}] ${FAILURE_HELP[kind]}`);
      logError(`  ${failure.name}: ${failure.message}`);
      return { exitCode: 2, checks: [], reason: reported.reason };
    }
  }

  const checks = [];

  checks.push({
    name: 'Poller Request Body',
    status: sentBody ? 'pass' : 'fail',
    detail: sentBody
      ? `the poller asked for ${sentBody.calendarCount} calendar(s) with its own request body`
      : `the poller sent no ${EVENT_RANGE_RPC} request this check could read`,
  });

  checks.push({
    name: 'Client Label',
    status: !sentBody ? 'skip' : sentBody.clientLabel ? 'pass' : 'fail',
    detail: sentBody?.clientLabel
      ? `the body carries its own client label (${sentBody.clientLabel})`
      : 'the body carries no client label',
  });

  const flag = sentBody?.occurrenceScheduleFlag ?? null;
  checks.push({
    name: 'Occurrence Schedule Flag',
    status: !sentBody ? 'skip' : flag === 1 ? 'pass' : 'fail',
    detail:
      flag === 1
        ? "client flags [6] is 1, so the answer carries each series' occurrence schedule"
        : `client flags [6] is ${flag === null ? 'absent' : flag}, so the answer would omit occurrence schedules`,
  });

  let secondaryIds = null;
  let secondaryError = null;
  if (secondaryAnswer) {
    try {
      secondaryIds = decoder.parseSecondaryCalendarIds(secondaryAnswer.text);
    } catch (err) {
      secondaryError = err;
    }
  }
  checks.push({
    name: 'Secondary Calendars',
    status: !secondaryAnswer ? 'fail' : secondaryError ? 'fail' : 'pass',
    detail: !secondaryAnswer
      ? `the poller sent no ${SECONDARY_CALENDARS_RPC} request`
      : secondaryError
        ? `parseSecondaryCalendarIds threw: ${secondaryError.message}`
        : `read ${secondaryIds.length} subscribed calendar id(s) the poller can ask for`,
  });

  checks.push({
    name: 'Poller Events',
    status: failure ? 'fail' : 'pass',
    detail: failure
      ? `the poller's own request was not usable: ${failure.name}: ${failure.message}`
      : `the poller read ${events?.length ?? 0} event(s) through its own request`,
  });

  reportResults(checks, log);

  const failedCount = checks.filter((check) => check.status === 'fail').length;
  if (failedCount > 0) {
    log(`\nCANARY FAILED: ${failedCount} structural check(s) reported failure.`);
    return { exitCode: 1, checks, reason: 'failed' };
  }

  log("\n✓ CANARY PASSED: Magical's own calendar request is still accepted and parsed.");
  return { exitCode: 0, checks, reason: 'passed' };
}
