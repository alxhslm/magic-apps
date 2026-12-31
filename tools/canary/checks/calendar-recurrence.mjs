/**
 * calendar-recurrence.mjs
 *
 * The check of Magical's recurrence expander over the live sync feed. The feed carries a series'
 * master, the occurrences Google materialised, the series' own schedule and the exclusions; the
 * expander in `apps/magical/src/main/calendar-recurrence.ts` turns that into the events the app shows.
 * This check feeds it the decoded live payload and reads what it emitted, so a change in either
 * the wire or the expander's expectations shows up here rather than on somebody's menu bar.
 *
 * The privacy properties hold for every driver. The payload stays in memory, nothing is written to
 * disk, and no event content is printed: counts, index positions and what moved leave this module.
 */

import { DEFAULT_RANGE_DAYS, rangeOfDays, reportResults } from './calendar-sync.mjs';

const noop = () => {};

/** The stamp the wire puts on an occurrence of a series, in the `_R` and materialised spellings. */
const OCCURRENCE_STAMP = /_R?\d{8}(?:T\d{6})?Z?$/;

/** Whether two instants are the same, to the second the wire spells them in. */
const sameInstant = (a, b) => Math.abs(a.getTime() - b.getTime()) < 1000;

/** The series an event belongs to, as the expander keys them. */
function seriesOf(event) {
  return event.seriesId ?? event.id;
}

/** Whether the event is the series' own rule-carrying record or its schedule holder. */
function holdsSeries(event) {
  return Boolean(event.recurrenceRule) || (event.occurrenceStarts?.length ?? 0) > 0;
}

/** Whether an event falls inside the window the feed was asked for. */
function overlaps(event, range) {
  return event.endTime >= range.start && event.startTime <= range.end;
}

/**
 * The UTC instants a series' `EXDATE` rules exclude.
 *
 * Read only from the spellings that name a UTC instant, `EXDATE:20261002T084000Z`, which is what
 * Google writes. A rule carrying a zone or a floating time names a wall clock that this reader
 * would have to place in a zone it does not know, so it is left to the series' own rule rather
 * than compared wrongly.
 */
export function excludedInstants(recurrenceExceptions = []) {
  const instants = [];
  for (const rule of recurrenceExceptions) {
    if (typeof rule !== 'string') continue;
    const separator = rule.indexOf(':');
    if (separator < 0) continue;
    for (const value of rule.slice(separator + 1).split(',')) {
      const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(value.trim());
      if (!match) continue;
      instants.push(
        new Date(Date.UTC(+match[1], +match[2] - 1, +match[3], +match[4], +match[5], +match[6])),
      );
    }
  }
  return instants;
}

function errorsDetail(errors) {
  return `${errors.length} error(s):\n      - ${errors.slice(0, 3).join('\n      - ')}`;
}

/**
 * Runs the recurrence check and reports what it found.
 *
 * Returns `{ exitCode, checks, reason }`, the same shape the other checks return. `checks` carries
 * no event content, and `reason` names the state the run ended in, so a driver can tell a changed
 * feed from a session that needs signing in.
 *
 * `decoder` is Magical's decoder, which reads the payload; `recurrence` is the module
 * `loadMagicalEntry('calendar-recurrence')` returns, whose `expandRecurringEvents` is the thing being checked;
 * `transport` is the CDP transport, or any function of the same shape. A window with no recurring
 * series in it skips the series checks rather than passing them: the expander still runs over what
 * the feed holds, so its pass-through is exercised either way.
 */
export async function runRecurrenceCanary({
  transport,
  decoder,
  recurrence,
  rangeDays = DEFAULT_RANGE_DAYS,
  log = noop,
  logError = noop,
  authHelp = {},
}) {
  const fetchResult = await transport({ rangeDays, log, logError });

  if (fetchResult.transportError) {
    return { exitCode: 2, checks: [], reason: fetchResult.transportError };
  }

  const rawText = typeof fetchResult.text === 'string' ? fetchResult.text : '';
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

  log('\n--- Calendar Recurrence Expansion ---');
  const checks = [];

  let decoded = null;
  let decodeError = null;
  try {
    decoded = decoder.parsePrefetchEventRangeResponse(rawText);
  } catch (err) {
    decodeError = err;
  }
  if (decodeError) {
    checks.push({
      name: 'Decoded Feed',
      status: 'fail',
      detail: `parsePrefetchEventRangeResponse threw: ${decodeError.message}`,
    });
    reportResults(checks, log);
    log('\nCANARY FAILED: 1 structural check(s) reported failure.');
    return { exitCode: 1, checks, reason: 'failed' };
  }

  const events = Array.isArray(decoded?.events) ? decoded.events : [];
  const range = rangeOfDays(rangeDays);
  const seriesEvents = events.filter((event) => !event.isCancelled && holdsSeries(event));

  checks.push({
    name: 'Recurring Series',
    status: seriesEvents.length > 0 ? 'pass' : 'skip',
    detail:
      seriesEvents.length > 0
        ? `the window holds ${seriesEvents.length} recurring series record(s)`
        : 'the window holds no recurring series (seed a series to exercise the expander)',
  });

  let expanded = null;
  let expansionError = null;
  try {
    expanded = recurrence.expandRecurringEvents(events, range);
  } catch (err) {
    expansionError = err;
  }

  checks.push({
    name: 'Expander',
    status: expansionError ? 'fail' : 'pass',
    detail: expansionError
      ? `expandRecurringEvents threw: ${expansionError.message}`
      : `expanded ${expanded?.length ?? 0} event(s) from ${events.length} decoded event(s) without error`,
  });

  // Only the shape of what came out is read: an id to key on, two instants, and the window.
  const shapeErrors = [];
  let emitted = [];
  if (!expansionError && Array.isArray(expanded)) {
    emitted = expanded;
    for (let i = 0; i < emitted.length; i++) {
      const event = emitted[i];
      if (typeof event.id !== 'string' || event.id.length === 0) {
        shapeErrors.push(`expanded event ${i} carries no id`);
        continue;
      }
      const start = event.startTime?.getTime?.();
      const end = event.endTime?.getTime?.();
      if (!Number.isFinite(start) || !Number.isFinite(end)) {
        shapeErrors.push(`expanded event ${i} carries an unreadable start or end`);
        continue;
      }
      if (end < start) shapeErrors.push(`expanded event ${i} ends before it starts`);
      if (end < range.start.getTime() || start > range.end.getTime()) {
        shapeErrors.push(`expanded event ${i} falls outside the window the feed was asked for`);
      }
    }
  }
  const shapeChecked = !expansionError && Array.isArray(expanded);
  checks.push({
    name: 'Expanded Shape',
    status: !shapeChecked
      ? 'skip'
      : emitted.length === 0
        ? 'skip'
        : shapeErrors.length > 0
          ? 'fail'
          : 'pass',
    detail: !shapeChecked
      ? 'the expander did not answer, so there is no shape to read'
      : emitted.length === 0
        ? 'the expander emitted no event to read'
        : shapeErrors.length > 0
          ? errorsDetail(shapeErrors)
          : `verified ids, instants and range membership across ${emitted.length} expanded event(s)`,
  });

  // A standalone event — no series rule, no schedule of its own and no occurrence stamp — is not
  // the expander's to rewrite, so it has to come through as it arrived.
  const standalone = events.filter(
    (event) =>
      !event.isCancelled &&
      !holdsSeries(event) &&
      !event.seriesId &&
      !OCCURRENCE_STAMP.test(event.id ?? ''),
  );
  const standaloneInWindow = standalone.filter((event) => overlaps(event, range));
  const dropped = standaloneInWindow.filter((event) => {
    const kept = emitted.find(
      (out) => out.id === event.id && sameInstant(out.startTime, event.startTime),
    );
    return !kept;
  });
  checks.push({
    name: 'Single Events Preserved',
    status:
      !shapeChecked || standaloneInWindow.length === 0
        ? 'skip'
        : dropped.length > 0
          ? 'fail'
          : 'pass',
    detail: !shapeChecked
      ? 'the expander did not answer, so no event can be looked for'
      : standaloneInWindow.length === 0
        ? 'the window holds no standalone event to follow through the expander'
        : dropped.length > 0
          ? `${dropped.length} standalone event(s) did not come through the expander as they arrived`
          : `followed ${standaloneInWindow.length} standalone event(s) through the expander unchanged`,
  });

  // Expansion may emit the wire's own materialised occurrences and the slots its schedule lists.
  // A slot the wire never named is one the app invented, and on a real calendar that puts a
  // meeting on screen Google cancelled.
  const scheduleBySeries = new Map();
  for (const event of events) {
    if (event.isCancelled || !(event.occurrenceStarts?.length > 0)) continue;
    scheduleBySeries.set(seriesOf(event), event.occurrenceStarts);
  }
  const materialisedIds = new Set(
    events.filter((event) => !event.isCancelled && !holdsSeries(event)).map((event) => event.id),
  );
  const invented = [];
  if (shapeChecked) {
    for (const event of emitted) {
      const series = event.seriesId;
      if (!series || !scheduleBySeries.has(series)) continue;
      if (materialisedIds.has(event.id)) continue;
      const listed = scheduleBySeries.get(series);
      if (!listed.some((start) => sameInstant(start, event.startTime))) invented.push(event.id);
    }
  }
  checks.push({
    name: 'Listed Slots',
    status: !shapeChecked
      ? 'skip'
      : scheduleBySeries.size === 0
        ? 'skip'
        : invented.length > 0
          ? 'fail'
          : 'pass',
    detail: !shapeChecked
      ? 'the expander did not answer, so no occurrence can be compared with its schedule'
      : scheduleBySeries.size === 0
        ? 'no series in the window lists its own occurrence schedule'
        : invented.length > 0
          ? `${invented.length} expanded occurrence(s) sit at a slot the series' schedule does not list`
          : `every expanded occurrence of ${scheduleBySeries.size} series sits at a listed or materialised slot`,
  });

  // A series carrying EXDATE rules names the occurrences it excludes. Those must not be emitted.
  const excludedBySeries = new Map();
  for (const event of events) {
    if (event.isCancelled || !(event.recurrenceExceptions?.length > 0)) continue;
    const instants = excludedInstants(event.recurrenceExceptions);
    if (instants.length === 0) continue;
    const series = seriesOf(event);
    excludedBySeries.set(series, [...(excludedBySeries.get(series) ?? []), ...instants]);
  }
  const exdateEvents = events.filter(
    (event) => !event.isCancelled && (event.recurrenceExceptions?.length ?? 0) > 0,
  );
  const stillEmitted = [];
  if (shapeChecked) {
    for (const event of emitted) {
      const series = event.seriesId;
      if (!series) continue;
      const excluded = excludedBySeries.get(series);
      if (!excluded) continue;
      if (excluded.some((instant) => sameInstant(instant, event.startTime)))
        stillEmitted.push(event.id);
    }
  }
  const excludedCount = [...excludedBySeries.values()].reduce((sum, list) => sum + list.length, 0);
  checks.push({
    name: 'Exclusions',
    status:
      !shapeChecked || exdateEvents.length === 0
        ? 'skip'
        : excludedCount === 0
          ? 'skip'
          : stillEmitted.length > 0
            ? 'fail'
            : 'pass',
    detail: !shapeChecked
      ? 'the expander did not answer, so no exclusion can be looked for'
      : exdateEvents.length === 0
        ? 'no series in the window excludes an occurrence (move or delete one occurrence to test)'
        : excludedCount === 0
          ? 'the EXDATE rules carry no UTC slot this check can compare'
          : stillEmitted.length > 0
            ? `${stillEmitted.length} excluded occurrence(s) were emitted anyway`
            : `${excludedCount} excluded occurrence(s) across ${exdateEvents.length} series stayed out of the expanded set`,
  });

  reportResults(checks, log);

  const failedCount = checks.filter((check) => check.status === 'fail').length;
  if (failedCount > 0) {
    log(`\nCANARY FAILED: ${failedCount} structural check(s) reported failure.`);
    return { exitCode: 1, checks, reason: 'failed' };
  }

  log('\n✓ CANARY PASSED: the live payload still expands through production recurrence logic.');
  return { exitCode: 0, checks, reason: 'passed' };
}
