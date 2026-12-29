/**
 * calendar-invites.mjs
 *
 * The check of the shapes Magical reads off an invitation: the conference link on an event, the
 * guest list and the account's own answer, and the `eid` an event's web URL carries. Each is read
 * from the decoded live payload with the production helpers — `unwrapRedirectors` and the
 * event-link readers — so a change in the wire shows up as a failing check here.
 *
 * The privacy properties hold for every driver. The payload stays in memory, nothing is written to
 * disk, and no event content is printed: counts and the names of what moved leave this module.
 */

import { URL } from 'node:url';
import { DEFAULT_RANGE_DAYS, reportResults } from './calendar-sync.mjs';

const noop = () => {};

function errorsDetail(errors) {
  return `${errors.length} error(s):\n      - ${errors.slice(0, 3).join('\n      - ')}`;
}

/**
 * Runs the invitation check and reports what it found.
 *
 * Returns `{ exitCode, checks, reason }`, the same shape the other checks return. `decoder` is
 * Magical's decoder, whose `unwrapRedirectors` and response codes are read here; `links` is the
 * module `loadMagicalEntry('event-links')` returns, whose eid readers are the ones the app uses; `transport` is the
 * CDP transport, or any function of the same shape. A calendar holding no invitation and no
 * conference link skips the checks rather than passing them, so a pass is never read as coverage
 * of a shape the window never carried.
 */
export async function runInvitesCanary({
  transport,
  decoder,
  links,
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

  log('\n--- Calendar Invitations And Links ---');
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

  // A conference link is stored behind Google's redirector on some events and plain on others, so
  // what the app reads is the address after unwrapping, not the one the wire sent.
  const conferenced = events.filter(
    (event) => typeof event.conferenceUrl === 'string' && event.conferenceUrl.length > 0,
  );
  const linkErrors = [];
  for (let i = 0; i < conferenced.length; i++) {
    let url;
    try {
      url = new URL(decoder.unwrapRedirectors(conferenced[i].conferenceUrl));
    } catch {
      linkErrors.push(`event ${i} carries a conference link that is not a URL after unwrapping`);
      continue;
    }
    if (url.protocol !== 'https:') {
      linkErrors.push(`event ${i} unwraps to a conference link that is not https`);
    }
  }
  checks.push({
    name: 'Conference Links',
    status: conferenced.length === 0 ? 'skip' : linkErrors.length > 0 ? 'fail' : 'pass',
    detail:
      conferenced.length === 0
        ? 'no event in the window carries a conference link (seed a video meeting to test)'
        : linkErrors.length > 0
          ? errorsDetail(linkErrors)
          : `unwrapped ${conferenced.length} conference link(s) to https addresses`,
  });

  const answered = new Set([
    decoder.RESPONSE_NEEDS_ACTION,
    decoder.RESPONSE_DECLINED,
    decoder.RESPONSE_TENTATIVE,
    decoder.RESPONSE_ACCEPTED,
  ]);
  const invited = events.filter(
    (event) =>
      (Array.isArray(event.attendees) && event.attendees.length > 0) ||
      (event.myResponseStatus !== 'notInvited' && event.myResponseStatus !== undefined),
  );
  const guestErrors = [];
  let guestRows = 0;
  let ownAnswers = 0;
  for (let i = 0; i < invited.length; i++) {
    const event = invited[i];
    for (const [j, attendee] of (event.attendees ?? []).entries()) {
      guestRows += 1;
      if (typeof attendee?.email !== 'string' || !attendee.email.includes('@')) {
        guestErrors.push(`event ${i} guest ${j} carries no address`);
      }
      if (!answered.has(attendee?.responseStatus)) {
        guestErrors.push(`event ${i} guest ${j} carries no recognised response status`);
      }
    }
    if (event.myResponseStatus === 'notInvited') continue;
    ownAnswers += 1;
    if (!answered.has(event.myResponseStatus)) {
      guestErrors.push(`event ${i} carries no recognised response status for the account`);
    }
  }
  checks.push({
    name: 'Invitations',
    status: invited.length === 0 ? 'skip' : guestErrors.length > 0 ? 'fail' : 'pass',
    detail:
      invited.length === 0
        ? 'no event in the window carries an invitation (invite the test account to one to test)'
        : guestErrors.length > 0
          ? errorsDetail(guestErrors)
          : `read ${guestRows} guest row(s) across ${invited.length} invited event(s), ${ownAnswers} of them answered by the account`,
  });

  // Every event Google hands over names itself in its web URL's `eid`, which the app's deep links
  // and its RSVP actions are built from. Half of it is the calendar id, and a link whose second
  // half is not an address names no event anywhere.
  const withEid = [];
  const eidErrors = [];
  for (let i = 0; i < events.length; i++) {
    const eid = links.extractEid(events[i]);
    if (!eid) continue;
    withEid.push(eid);
    if (!links.isWellFormedEid(eid)) {
      eidErrors.push(`event ${i} carries an eid whose halves are not an event and a calendar`);
    }
  }
  checks.push({
    name: 'Event Links',
    status: withEid.length === 0 ? 'skip' : eidErrors.length > 0 ? 'fail' : 'pass',
    detail:
      withEid.length === 0
        ? 'no event in the window resolves an eid from its web URL'
        : eidErrors.length > 0
          ? errorsDetail(eidErrors)
          : `resolved ${withEid.length} eid(s) whose halves are well formed`,
  });

  reportResults(checks, log);

  const failedCount = checks.filter((check) => check.status === 'fail').length;
  if (failedCount > 0) {
    log(`\nCANARY FAILED: ${failedCount} structural check(s) reported failure.`);
    return { exitCode: 1, checks, reason: 'failed' };
  }

  log(
    '\n✓ CANARY PASSED: invitation, conference-link and eid shapes still read as production expects.',
  );
  return { exitCode: 0, checks, reason: 'passed' };
}
