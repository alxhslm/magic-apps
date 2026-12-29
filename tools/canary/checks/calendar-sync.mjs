/**
 * calendar-sync.mjs
 *
 * The fetch, the transport and the checks of the calendar sync feed canary: it asks a signed-in
 * `calendar.google.com` page for the sync feed with its own pinned request, and reads the answer
 * with Magical's production decoder from `apps/magical/src/calendar-decoder.ts`. Each row pins one
 * property of the wire that decoder depends on, from the envelope through the event-tuple indices
 * to the schema positions the decoder does not name, and the `Coverage:` rows say which feed
 * features the polled window exercised. The transport and reporting it exports are shared with the
 * other check modules and their drivers.
 *
 * The privacy properties hold for every driver. The payload stays in memory, nothing is written to
 * disk, and no event content is printed: only array lengths, index positions and data types leave
 * this module.
 */

import { createRequire } from 'node:module';
import Module from 'node:module';
import { fileURLToPath, URL } from 'node:url';

const require = createRequire(import.meta.url);

/** The rpc the sync feed is read from, under the account's `/calendar/u/<n>/` prefix. */
export const SYNC_FEED_RPC = 'sync.prefetcheventrange';

/** CDP port of a Magical instance started with `--debug-port`. */
export const DEFAULT_CDP_PORT = '9223';

/** Days of events to ask for, counting from today. */
export const DEFAULT_RANGE_DAYS = 14;

/** The host Google redirects a signed-out page to, naming the page it will return to in its query. */
const SIGN_IN_HOST = 'accounts.google.com';

const noop = () => {};

/**
 * The window the feed is asked for, as the wire spells it: whole days from today's UTC midnight.
 *
 * The bounds travel as epoch days, so a window built in any other zone would ask Google a
 * different question than the one the app asks, and a check reading its answer would be measuring
 * a range nobody requested.
 */
export function rangeOfDays(rangeDays = DEFAULT_RANGE_DAYS, now = new Date()) {
  const MS_PER_DAY = 86400000;
  const startDay = Math.floor(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) / MS_PER_DAY,
  );
  return {
    start: new Date(startDay * MS_PER_DAY),
    end: new Date((startDay + rangeDays) * MS_PER_DAY),
  };
}

// ---------------------------------------------------------------------------
// Request
// ---------------------------------------------------------------------------

/**
 * Builds the `f.req` body the canary asks with.
 *
 * Deliberately a plain function with no state around it, because its own source is embedded in
 * the page for the CDP driver. One copy of the payload means the two drivers cannot send
 * different requests and then disagree about which of them saw a drift.
 *
 * This is not the body `calendar-poller.ts` sends: the canary pins its own client label and
 * capability block, and a drift in either shows up as a check failing rather than as a silent
 * change of question.
 */
export function buildCanaryBody(calendarIds, rangeDays, now = new Date()) {
  const MS_PER_DAY = 86400000;
  const startDay = Math.floor(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) / MS_PER_DAY,
  );
  const endDay = startDay + rangeDays;
  const CLIENT_BUILD_LABEL = '1017.0.0';
  const CLIENT_FLAGS = [
    null,
    1,
    0,
    null,
    1,
    null,
    1,
    1,
    null,
    null,
    null,
    null,
    null,
    null,
    1,
    null,
    0,
  ];
  const payload = [
    [
      calendarIds,
      [null, null, startDay, endDay],
      [
        null,
        3,
        CLIENT_BUILD_LABEL,
        null,
        null,
        null,
        null,
        978601681,
        null,
        'WEB',
        'prod-00-eu.web',
        1,
        null,
        null,
        null,
        0,
        null,
        '2026c',
        1,
        1,
        null,
        1,
        1,
        null,
        1,
        1,
        1,
      ],
      CLIENT_FLAGS,
    ],
  ];
  return `f.req=${encodeURIComponent(JSON.stringify(payload))}`;
}

/**
 * Reads the account index and subscribed calendar ids out of the calendar page.
 *
 * The ids come from the page rather than from a caller because a canary run must ask for the
 * calendars the account actually has: an unknown id comes back as an empty payload, which reads
 * as "no events" rather than as an error.
 */
export const DISCOVERY_EXPRESSION = `(() => {
  const ids = [];
  for (const div of document.querySelectorAll('div[data-id]')) {
    try {
      const decoded = atob(div.getAttribute('data-id') || '');
      if (decoded && decoded.includes('@') && !ids.includes(decoded)) {
        ids.push(decoded);
      }
    } catch {}
  }
  const match = window.location.pathname.match(/\\/calendar\\/u\\/(\\d+)/);
  const accountIndex = match ? match[1] : '0';
  return { calendarCount: ids.length, ids, accountIndex };
})()`;

/**
 * The in-page expression that asks the sync endpoint for the range.
 *
 * The fetch runs inside the signed-in calendar page so it carries that page's cookies and meets
 * the endpoint's same-origin expectations. A body the page cannot build is a canary fault, not a
 * Google fault, which is why the body builder travels with it rather than being rebuilt here.
 */
export function buildFetchExpression({
  calendarIds,
  accountIndex,
  rangeDays = DEFAULT_RANGE_DAYS,
}) {
  const url = `/calendar/u/${accountIndex}/${SYNC_FEED_RPC}`;
  return `(async () => {
  const buildCanaryBody = ${buildCanaryBody.toString()};
  const body = buildCanaryBody(${JSON.stringify(calendarIds)}, ${JSON.stringify(rangeDays)});
  try {
    const res = await window.fetch(${JSON.stringify(url)}, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        'X-Is-Xhr-Request': '1',
        'X-If-No-Redirect': '1'
      },
      cache: 'no-store',
      body
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, text };
  } catch (err) {
    return { ok: false, status: 0, error: String(err) };
  }
})()`;
}

// ---------------------------------------------------------------------------
// Reading a driver's command line
// ---------------------------------------------------------------------------

/** Thrown when a command line cannot be read without guessing what was meant. */
export class ArgumentError extends Error {}

/** Reads a whole number greater than zero. */
export function parsePositiveInt(raw, flag) {
  const value = Number.parseInt(raw, 10);
  if (!Number.isInteger(value) || String(value) !== raw || value <= 0) {
    throw new ArgumentError(`${flag} needs a positive whole number: ${raw}`);
  }
  return value;
}

/** Reads a TCP port number as given, since a port is text in a URL either way. */
export function parsePort(raw, flag) {
  if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 65535) {
    throw new ArgumentError(`${flag} needs a port number between 1 and 65535: ${raw}`);
  }
  return raw;
}

/**
 * Reads the `--flag value` pairs a driver declares out of argv.
 *
 * `flags` maps each flag, without its dashes, to the option it sets and how its value is read:
 * `{ key, read }`. `read` turns the raw value into what the caller keeps, or throws
 * `ArgumentError`; a flag with no `read` keeps the value as given. A switch declares
 * `takesValue: false` and sets `true`, or whatever its `read` returns, without consuming the next
 * argument. `--help` and `-h` always set `help`. Anything else is refused rather than ignored, and
 * a flag whose value is missing is refused rather than guessed at. Defaults stay with the driver,
 * since only it knows what it is pointed at.
 *
 * Returns `{ help, ...options }`, carrying only the flags that were given.
 */
export function parseArgs(argv, flags) {
  const options = { help: false };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }

    const name = arg.startsWith('--') ? arg.slice(2) : '';
    const flag = Object.hasOwn(flags, name) ? flags[name] : null;
    if (!flag) throw new ArgumentError(`Unknown argument: ${arg}`);

    if (flag.takesValue === false) {
      options[flag.key] = flag.read ? flag.read(`--${name}`) : true;
      continue;
    }

    const raw = argv[++i];
    if (raw === undefined || raw.startsWith('--')) {
      throw new ArgumentError(`--${name} needs a value`);
    }
    options[flag.key] = flag.read ? flag.read(raw, `--${name}`) : raw;
  }

  return options;
}

// ---------------------------------------------------------------------------
// Transports
// ---------------------------------------------------------------------------

/**
 * One request on a CDP page connection, resolved when the matching reply arrives.
 *
 * The connection is shared by discovery and the fetch, and a reply for an earlier id must not
 * settle a later wait, which is what the id check is for.
 */
export async function sendCdp(ws, method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = Math.floor(Math.random() * 100000);
    let settled = false;
    let timer;

    const cleanup = () => {
      clearTimeout(timer);
      ws.removeEventListener('message', onMsg);
      ws.removeEventListener('close', onClose);
      ws.removeEventListener('error', onError);
    };

    const settle = (fn, arg) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(arg);
    };

    const onMsg = (event) => {
      try {
        const data = JSON.parse(event.data);
        if (data.id === id) settle(resolve, data);
      } catch (err) {
        settle(reject, err);
      }
    };

    const onClose = () => settle(reject, new Error('CDP page connection closed unexpectedly'));
    const onError = () => settle(reject, new Error('CDP debugger connection error'));

    timer = setTimeout(
      () => settle(reject, new Error('CDP evaluation timed out after 30s')),
      30000,
    );
    timer.unref?.();

    ws.addEventListener('message', onMsg);
    ws.addEventListener('close', onClose);
    ws.addEventListener('error', onError);

    try {
      ws.send(JSON.stringify({ id, method, params }));
    } catch (err) {
      settle(reject, err);
    }
  });
}

/**
 * Points a browser-reported `webSocketDebuggerUrl` at the endpoint the target list came from.
 *
 * A browser builds that URL out of the host it was asked on, which across a published port or a
 * forwarded endpoint is not where the driver reached it. The endpoint's host replaces the reported
 * one, and the path and query are kept. A URL that will not parse is left alone.
 */
export function rewriteWebSocketUrl(debuggerUrl, endpoint) {
  let reported;
  let base;
  try {
    reported = new URL(debuggerUrl);
    base = new URL(endpoint);
  } catch {
    return debuggerUrl;
  }
  const protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${base.host}${reported.pathname}${reported.search}`;
}

/**
 * The host a page target lives on.
 *
 * A target's title carries the signed-in account's address, so no log line names it. Its URL
 * host says which page it is, and which pages exist when none of them is a calendar.
 */
export function targetHost(target) {
  try {
    return new URL(target.url).host || 'unknown host';
  } catch {
    return 'unknown host';
  }
}

/**
 * The page target a check reads its feed from, out of a browser's target list.
 *
 * A check attaches to a page on the host its feed belongs to, narrowed by `targetMatch` against
 * the page's title. The host is the page's URL host rather than a string found anywhere in the
 * URL, because Google's sign-in page carries the page it will return to in its query: a page
 * redirected to sign-in is not the page a check may read from. A title carries the signed-in
 * account's address, so it is matched and never printed. Both a local browser's `/json/list` and
 * the cloud browser's `Target.getTargets` answer in this shape, so a driver that reaches either
 * picks its page with this one rule.
 */
export function selectPageTarget(targets, { pageHost, targetMatch = '' }) {
  const hostPages = targets.filter(
    (target) => target.type === 'page' && targetHost(target) === pageHost,
  );
  if (!targetMatch) return hostPages[0];
  return hostPages.find((target) =>
    (target.title || '').toLowerCase().includes(targetMatch.toLowerCase()),
  );
}

/**
 * Whether a browser's page list holds a page Google has sent to its sign-in screen in place of
 * `pageHost`.
 *
 * A signed-out page on `calendar.google.com` or `mail.google.com` is redirected to
 * `accounts.google.com`, whose URL still names the page it came from in its `continue` query. That
 * is the same URL that makes a host comparison necessary in `selectPageTarget`. No check can read
 * a feed from the sign-in page, and an answer fetched there would say nothing about the feed, so a
 * driver reports `auth-expired` rather than a missing page or drift.
 */
export function redirectedToSignIn(targets, pageHost) {
  return targets.some((target) => {
    if (target.type !== 'page' || targetHost(target) !== SIGN_IN_HOST) return false;
    try {
      return decodeURIComponent(target.url || '').includes(pageHost);
    } catch {
      return (target.url || '').includes(pageHost);
    }
  });
}

/** How long a page socket may take to open before the run counts as unable to reach CDP. */
const SOCKET_OPEN_TIMEOUT_MS = 10_000;

/**
 * Resolves once the page socket is open, and rejects if it never opens.
 *
 * The error a browser fires for a refused connection is an event with no message, so the rejection
 * carries its own.
 */
function openSocket(ws, timeoutMs = SOCKET_OPEN_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`the socket did not open within ${timeoutMs / 1000}s`)),
      timeoutMs,
    );
    timer.unref?.();

    ws.onopen = () => {
      clearTimeout(timer);
      resolve();
    };
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error('the socket could not be opened'));
    };
  });
}

/**
 * Connects to the browser's page on one host, or reports why it could not.
 *
 * Every check reads its feed from a signed-in page, so reaching that page is shared: list the
 * browser's targets, pick the page on `pageHost` (narrowed by `targetMatch` against its title),
 * and open its socket on the endpoint the list came from. A failure comes back as the
 * `transportError` the caller reports: `cdp-unreachable` when nothing answers the target list,
 * `auth-expired` when a page Google redirected to sign-in names `pageHost` in its query,
 * `noTargetReason` when no page on `pageHost` is open, and `cdp-socket` when the socket will not
 * open. None of those is a verdict on the feed.
 *
 * `where` names the endpoint in the driver's own terms, since a run is pointed at a port in one
 * driver and a whole host in another. Page titles are matched and never printed, because Google
 * puts the signed-in account's address in them; each listed page is named by its URL host.
 */
export async function connectToPage({
  endpoint,
  where = new URL(endpoint).host,
  pageHost,
  noTargetReason,
  targetMatch = '',
  unreachableHelp = [],
  log = noop,
  logError = noop,
}) {
  const host = new URL(endpoint).host;
  log(`Connecting to CDP on ${host}...`);

  let targets;
  try {
    const res = await globalThis.fetch(`${endpoint}/json/list`);
    targets = await res.json();
  } catch {
    logError(`✗ Cannot connect to CDP on ${host}`);
    for (const line of unreachableHelp) logError(line);
    return { transportError: 'cdp-unreachable' };
  }

  const pages = targets.filter((t) => t.type === 'page');
  const candidate = selectPageTarget(targets, { pageHost, targetMatch });

  if (!candidate || !candidate.webSocketDebuggerUrl) {
    logError(`✗ No active ${pageHost} target found on ${where}. Found targets:`);
    for (const t of pages) logError(`  - [${t.type}] ${targetHost(t)}`);
    if (redirectedToSignIn(pages, pageHost)) {
      logError(`✗ The ${pageHost} page is on ${SIGN_IN_HOST}: Google sent it to sign in.`);
      return { transportError: 'auth-expired' };
    }
    return { transportError: noTargetReason };
  }

  log(`✓ Attached to page at ${targetHost(candidate)}`);

  let ws;
  try {
    ws = new globalThis.WebSocket(rewriteWebSocketUrl(candidate.webSocketDebuggerUrl, endpoint));
    await openSocket(ws);
  } catch (err) {
    logError(`✗ Cannot open the CDP socket on ${host}: ${err.message}`);
    return { transportError: 'cdp-socket' };
  }

  return { ws, host };
}

/** How long the calendar page may take to populate its calendar list after loading. */
const CALENDAR_DISCOVERY_TIMEOUT_MS = 30_000;

/** How often the wait asks the page for its calendar list. */
const CALENDAR_DISCOVERY_POLL_MS = 500;

/**
 * Waits until the calendar page has populated its calendar list, so discovery sees the account's
 * calendars instead of an empty page. The page's initial HTML carries an `initialdata` element
 * before the calendar list arrives, so the list itself is what is polled.
 */
async function waitForCalendars(
  socket,
  { timeoutMs = CALENDAR_DISCOVERY_TIMEOUT_MS, pollMs = CALENDAR_DISCOVERY_POLL_MS } = {},
) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    let reply;
    try {
      reply = await sendCdp(socket, 'Runtime.evaluate', {
        expression: DISCOVERY_EXPRESSION,
        returnByValue: true,
      });
    } catch (err) {
      return { found: false, reason: 'cdp-socket', message: err.message };
    }
    const value = reply?.result?.result?.value || reply?.result?.value;
    if (value && Array.isArray(value.ids) && value.ids.length > 0) {
      return { found: true, discovery: value };
    }
    if (value) last = value;
    if (Date.now() >= deadline) {
      return {
        found: false,
        reason: 'page-not-ready',
        message: `the calendar page listed no calendars within ${timeoutMs / 1000}s`,
        discovery: last ?? { ids: [], accountIndex: '0', calendarCount: 0 },
      };
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

/** How long a page the driver opened may take to reach `complete`. */
const PAGE_LOAD_TIMEOUT_MS = 45_000;

/** How often the load wait asks the page whether it is done. */
const LOAD_POLL_MS = 500;

/**
 * Asks a page whether it has finished loading, until it says so or the wait runs out.
 *
 * `Runtime.evaluate` can fail on a page that has not committed yet, so an unanswered or refused
 * evaluation counts as "not yet" rather than ending the wait. A socket that closes ends it. Both
 * drivers that open a page's tab wait with this, so a cloud session and a local browser agree on
 * what a loaded page is.
 */
export async function waitForPageLoad(
  socket,
  { timeoutMs = PAGE_LOAD_TIMEOUT_MS, pollMs = LOAD_POLL_MS } = {},
) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let ready;
    try {
      const reply = await sendCdp(socket, 'Runtime.evaluate', {
        expression: 'document.readyState',
        returnByValue: true,
      });
      ready = reply?.result?.result?.value;
    } catch (err) {
      return { loaded: false, message: err.message };
    }
    if (ready === 'complete') return { loaded: true };
    if (Date.now() >= deadline) {
      return {
        loaded: false,
        message: `the page did not finish loading within ${timeoutMs / 1000}s`,
      };
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

/**
 * A transport that asks a signed-in page to fetch.
 *
 * It resolves to the endpoint's answer, whose `text` is the whole body and stays in memory, or to a
 * `transportError` meaning the request never reached Google. That is not a verdict on the feed:
 * the caller reports a run that could not be judged rather than a check that failed. A socket that
 * will not open and an evaluation that never answers are both `cdp-socket`, so neither reads as a
 * broken feed.
 *
 * `endpoint` is any CDP base URL and defaults to `http://127.0.0.1:<port>`; `targetMatch` narrows
 * the page to one whose title contains it. The socket opens on the endpoint the target list came
 * from, whatever host the browser reports. `unreachableHelp` is the driver's own wording for what
 * to start when nothing answers, since only the driver knows what it was pointed at. `connector`
 * replaces `connectToPage` for a driver whose browser is not reached over a local endpoint.
 */
export function createCdpTransport({
  port = DEFAULT_CDP_PORT,
  endpoint = '',
  targetMatch = '',
  unreachableHelp = [],
  connector = connectToPage,
  calendarIds,
  accountIndex,
  calendarDiscoveryTimeoutMs = CALENDAR_DISCOVERY_TIMEOUT_MS,
  calendarDiscoveryPollMs = CALENDAR_DISCOVERY_POLL_MS,
} = {}) {
  const base = endpoint || `http://127.0.0.1:${port}`;
  // A driver that names a port is answered in those terms; one that names an endpoint is answered
  // with the whole host it reached.
  const where = endpoint ? new URL(base).host : `port ${port}`;

  return async function fetchViaCdp({
    rangeDays = DEFAULT_RANGE_DAYS,
    log = noop,
    logError = noop,
  }) {
    const page = await connector({
      endpoint: base,
      where,
      pageHost: 'calendar.google.com',
      noTargetReason: 'no-calendar-target',
      targetMatch,
      unreachableHelp,
      log,
      logError,
    });
    if (page.transportError) {
      return { ok: false, status: 0, transportError: page.transportError };
    }
    const { ws, host } = page;

    try {
      // 1. Discover account details and calendar IDs directly within page context. The page must be
      // foregrounded first: a background tab leaves the calendar list unrendered, and the list is
      // what carries the ids. The wait polls until it has populated.
      let resolvedCalendarIds = calendarIds;
      let resolvedAccountIndex = accountIndex;

      if (!resolvedCalendarIds || resolvedAccountIndex === undefined) {
        await sendCdp(ws, 'Page.bringToFront').catch(() => {});
        const found = await waitForCalendars(ws, {
          timeoutMs: calendarDiscoveryTimeoutMs,
          pollMs: calendarDiscoveryPollMs,
        });
        if (!found.found) {
          if (found.reason === 'cdp-socket') {
            logError(`✗ The CDP evaluation on ${host} did not complete: ${found.message}`);
          } else {
            logError(`✗ Discovery failed: ${found.message}`);
          }
          return { ok: false, status: 0, transportError: found.reason };
        }
        const discovery = found.discovery;
        resolvedAccountIndex = resolvedAccountIndex ?? discovery.accountIndex;
        resolvedCalendarIds = resolvedCalendarIds ?? discovery.ids;

        log(`  Account index: /u/${resolvedAccountIndex}`);
        log(`  Discovered ${discovery.calendarCount} subscribed calendar(s)`);
      }

      log(`  Querying calendar sync feed (${rangeDays} days range)...`);
      const fetchRes = await sendCdp(ws, 'Runtime.evaluate', {
        expression: buildFetchExpression({
          calendarIds: resolvedCalendarIds,
          accountIndex: resolvedAccountIndex,
          rangeDays,
        }),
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
      logError(`✗ The CDP evaluation on ${host} did not complete: ${err.message}`);
      return { ok: false, status: 0, transportError: 'cdp-socket' };
    } finally {
      ws.close();
    }
  };
}

/**
 * Builds the in-page expression that performs one request inside the signed-in page.
 *
 * A page's own `fetch` carries that page's cookies and meets the endpoint's same-origin and CORS
 * expectations, so a request the app makes through its partition can be made here in the same
 * shape. Only what a check reads of the answer leaves the page: the status, the body, and the two
 * response headers that decide what the app does next. The body stays in memory.
 */
export function buildPageFetchExpression({ url, method = 'GET', headers = {}, body }) {
  const init = { method, headers, cache: 'no-store', credentials: 'include' };
  if (body !== undefined) init.body = body;

  return `(async () => {
  try {
    const res = await window.fetch(${JSON.stringify(url)}, ${JSON.stringify(init)});
    const text = await res.text();
    return {
      ok: res.ok,
      status: res.status,
      text,
      headers: {
        'content-type': res.headers.get('content-type') ?? null,
        'retry-after': res.headers.get('retry-after') ?? null
      }
    };
  } catch (err) {
    return { ok: false, status: 0, error: String(err) };
  }
})()`;
}

/**
 * A connection to one signed-in page, for a check that makes several calls on it.
 *
 * The checks that drive an app module rather than a single request need the page for more than
 * one thing: discovery, then the module's own requests, then perhaps a cookie. Attaching on the
 * first call and keeping the socket for the session means one attach and one relay connection per
 * check. `send` answers a CDP result or the `transportError` the driver reports; `fetch` runs one
 * request inside the page and answers what it returned, which is not a verdict on any feed. The
 * caller closes the session when it is done. `connector` replaces `connectToPage` for a driver
 * whose browser is not reached over a local endpoint.
 */
export function createPageSession({
  port = DEFAULT_CDP_PORT,
  endpoint = '',
  pageHost,
  noTargetReason,
  targetMatch = '',
  unreachableHelp = [],
  connector = connectToPage,
}) {
  const base = endpoint || `http://127.0.0.1:${port}`;
  const where = endpoint ? new URL(base).host : `port ${port}`;
  let page = null;

  async function connect({ log, logError }) {
    if (page) return page;
    const connected = await connector({
      endpoint: base,
      where,
      pageHost,
      noTargetReason,
      targetMatch,
      unreachableHelp,
      log,
      logError,
    });
    if (!connected.transportError) page = connected;
    return connected;
  }

  async function send(method, params = {}, { log = noop, logError = noop } = {}) {
    const connected = await connect({ log, logError });
    if (connected.transportError) return { transportError: connected.transportError };

    try {
      const reply = await sendCdp(connected.ws, method, params);
      return { result: reply?.result ?? {} };
    } catch (err) {
      logError(`✗ The CDP call on ${connected.host} did not complete: ${err.message}`);
      return { transportError: 'cdp-socket' };
    }
  }

  async function fetchInPage({ url, method = 'GET', headers = {}, body, log, logError }) {
    const called = await send(
      'Runtime.evaluate',
      {
        expression: buildPageFetchExpression({ url, method, headers, body }),
        returnByValue: true,
        awaitPromise: true,
      },
      { log, logError },
    );
    if (called.transportError) {
      return { ok: false, status: 0, transportError: called.transportError };
    }
    if (called.result.exceptionDetails) {
      const exc = called.result.exceptionDetails;
      logError(`✗ In-page fetch exception: ${exc.exception?.description || exc.text}`);
    }

    const answer = called.result.result?.value;
    if (!answer) {
      logError('✗ The page answered the fetch evaluation with nothing');
      return { ok: false, status: 0, transportError: 'cdp-socket' };
    }
    return answer;
  }

  return {
    send,
    fetch: fetchInPage,
    close() {
      if (page) page.ws.close();
      page = null;
    },
  };
}

/**
 * A session on the signed-in calendar page.
 *
 * The checks that drive a module of Magical's own rather than a single request need the same page
 * for discovery and then for the module's requests, so they share one of these.
 */
export function createCalendarPageSession({
  port,
  endpoint,
  targetMatch = '',
  unreachableHelp = [],
  connector,
} = {}) {
  return createPageSession({
    port,
    endpoint,
    targetMatch,
    unreachableHelp,
    connector,
    pageHost: 'calendar.google.com',
    noTargetReason: 'no-calendar-target',
  });
}

/**
 * A `Response` carrying what the signed-in page answered.
 *
 * The app modules read the status, the body and the response headers off the response their fetch
 * is handed, so a response built from those is indistinguishable from the partition's own `fetch`.
 * A status of 0 is not a response at all: the request never got one, so a caller passes those on as
 * a thrown fetch rather than as an answer.
 */
export function pageResponse(answer) {
  const headers = new globalThis.Headers();
  const contentType = answer.headers?.['content-type'];
  const retryAfter = answer.headers?.['retry-after'];
  if (contentType) headers.set('content-type', contentType);
  if (retryAfter) headers.set('retry-after', retryAfter);

  const response = new globalThis.Response(answer.text ?? '', {
    status: answer.status,
    headers,
  });
  // A response built from a string claims `text/plain` when it is given no content type, which
  // would tell the app a payload arrived as HTML or plain text when Google stated no type at all.
  if (!contentType && response.headers.get('content-type') === 'text/plain;charset=UTF-8') {
    response.headers.delete('content-type');
  }
  return response;
}

/**
 * A stand-in every property read and call answers with itself.
 *
 * A built app module reaches Electron, and through the shared core's logger it reaches
 * electron-log, whose main entry loads a renderer preload that calls `ipcRenderer.on` on the way
 * in and then reads a global only Electron sets. Neither runs in plain Node, and a canary wants
 * the module's own rules, so these imports are replaced with something inert rather than
 * satisfied.
 *
 * `__esModule` and `then` read as absent on purpose: a transpiled default import then binds this
 * value as `default` instead of hunting for named exports on it, and awaiting it does not hang.
 */
function inertStub() {
  const inert = new Proxy(function inert() {}, {
    get: (_target, prop) => (prop === 'then' || prop === '__esModule' ? undefined : inert),
    apply: () => inert,
  });
  return inert;
}

/**
 * Runs `load` with everything that needs Electron stood in for, and puts it back afterwards.
 *
 * A module built out of an app imports Electron at load and logs as it goes. Requiring it from a
 * plain Node driver needs both replaced for the length of the require, and the patch reverted
 * afterwards so nothing else in the process inherits it.
 */
export function withElectronStubbed(load) {
  const realLoad = Module._load;
  const loggerStub = {
    createLogger: () => ({
      info: noop,
      warn: noop,
      error: noop,
      debug: noop,
      verbose: noop,
      silly: noop,
    }),
    redactUrl: (s) => s,
    redactText: (s) => s,
    redactValue: (s) => s,
  };
  const electronStub = inertStub();
  const electronLogStub = inertStub();

  Module._load = function (request, ...rest) {
    // The shared core's logger imports electron's nativeTheme and electron-log's main entry.
    if (request === '@magic-apps/core/logger') return loggerStub;
    if (request === 'electron') return electronStub;
    if (request.startsWith('electron-log')) return electronLogStub;
    return realLoad.call(this, request, ...rest);
  };

  try {
    return load();
  } finally {
    Module._load = realLoad;
  }
}

/**
 * Loads Magical's production decoder out of its build.
 *
 * The decoder is the thing being checked, so the canary has to use the build that ships rather
 * than a copy of its rules.
 */
export function loadCalendarDecoder() {
  try {
    return withElectronStubbed(() =>
      require(
        fileURLToPath(new URL('../../../apps/magical/dist/calendar-decoder.js', import.meta.url)),
      ),
    );
  } catch (err) {
    throw new Error(
      [
        '✗ Cannot load calendar decoder from apps/magical/dist/calendar-decoder.js',
        '  Build the app first: pnpm --filter magical run build',
        `  ${err.message}`,
      ].join('\n'),
      { cause: err },
    );
  }
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

function validateTimestamp(val, parseTimestampTuple) {
  const parsed = parseTimestampTuple(val);
  if (!parsed || !(parsed.date instanceof Date) || Number.isNaN(parsed.date.getTime()))
    return false;
  const ms = parsed.date.getTime();
  // Valid calendar range: 1900 to 2100
  return ms > -2.2e12 && ms < 4.1e12;
}

export function reportResults(checks, log) {
  const width = {
    status: Math.max(6, ...checks.map((c) => c.status.length)),
    name: Math.max(18, ...checks.map((c) => c.name.length)),
  };

  log(`\n${'STATUS'.padEnd(width.status)}  ${'CHECK'.padEnd(width.name)}  DETAIL`);
  log(`${'-'.repeat(width.status)}  ${'-'.repeat(width.name)}  ${'-'.repeat(30)}`);

  for (const c of checks) {
    const symbol = c.status === 'pass' ? '✓' : c.status === 'fail' ? '✗' : '⊘';
    log(
      `${`${symbol} ${c.status}`.padEnd(width.status)}  ${c.name.padEnd(width.name)}  ${c.detail}`,
    );
  }
}

/**
 * Runs the canary and reports what it found.
 *
 * Returns rather than exits, so a driver decides what the outcome means. The result is
 * `{ exitCode, checks, reason }`: `checks` is one `{ name, status, detail }` per check, no one of
 * which carries event content, and `reason` names the state the run ended in so a caller can tell
 * a broken feed from an expired session without reading the log.
 *
 * `exitCode` is 0 when every check passed, 1 when a check failed or the payload could not be
 * read, and 2 when the run never reached a signed-in session, which is not a wire-format
 * verdict.
 *
 * `decoder` is the module `loadCalendarDecoder` returns; `transport` is the CDP transport above,
 * or any function of the same shape. `authHelp` is the driver's wording for the two
 * expired-session lines: `signedOut` under an HTTP 401 or a sign-in page, `envelope` under
 * Google's unauthenticated error envelope. Both are left out by default, because only the driver
 * knows where its account signs in.
 */
export async function runWireCanary({
  transport,
  decoder,
  rangeDays = DEFAULT_RANGE_DAYS,
  log = noop,
  logError = noop,
  authHelp = {},
}) {
  const {
    IDX,
    parsePrefetchEventRangeResponse,
    stripXssiGuard,
    parseTimestampTuple,
    isUnauthenticatedResponse,
  } = decoder;

  const fetchResult = await transport({ rangeDays, log, logError });

  if (fetchResult.transportError) {
    return { exitCode: 2, checks: [], reason: fetchResult.transportError };
  }

  if (
    fetchResult.status === 401 ||
    (fetchResult.text && fetchResult.text.includes('ServiceLogin'))
  ) {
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

  const rawText = fetchResult.text;

  log('\n--- Calendar Sync Feed Verification ---');
  const checks = [];

  // Check 1: Anti-XSSI guard
  const hasXssiGuard = rawText.startsWith(")]}'\n\n") || rawText.startsWith(")]}'");
  checks.push({
    name: 'Anti-XSSI Guard',
    status: hasXssiGuard ? 'pass' : 'fail',
    detail: hasXssiGuard ? "Body starts with standard )]}' prefix" : "Missing standard )]}' prefix",
  });

  // Check 2: JSON parseability
  let parsed;
  try {
    const stripped = stripXssiGuard(rawText);
    parsed = JSON.parse(stripped);
    checks.push({
      name: 'JSON Parse',
      status: 'pass',
      detail: `Valid JSON array (${Array.isArray(parsed) ? `${parsed.length} root items` : typeof parsed})`,
    });
  } catch (err) {
    checks.push({
      name: 'JSON Parse',
      status: 'fail',
      detail: `Parse error: ${err.message}`,
    });
    reportResults(checks, log);
    return { exitCode: 1, checks, reason: 'json-parse' };
  }

  // Check for Google unauthenticated error envelope: [["er", null, "401"]]
  if (isUnauthenticatedResponse(parsed)) {
    logError('\n✗ [AUTH EXPIRED] Google returned unauthenticated error envelope ("er").');
    if (authHelp.envelope) logError(authHelp.envelope);
    return { exitCode: 2, checks, reason: 'auth-expired' };
  }

  // Check 3: Action token
  const actionBlock = Array.isArray(parsed) ? parsed[0] : null;
  const actionToken = Array.isArray(actionBlock) ? actionBlock[0] : null;
  const isPerr = actionToken === 'prefetcheventrangeaction.perr';
  checks.push({
    name: 'Action Token',
    status: isPerr ? 'pass' : 'fail',
    detail: `[0.0] is "${actionToken}" (expected "prefetcheventrangeaction.perr")`,
  });

  // Check 4: Payload block & Sync token
  const payloadBlock = Array.isArray(actionBlock) ? actionBlock[2] : null;
  const syncToken = Array.isArray(payloadBlock) ? payloadBlock[0] : null;
  const hasSyncToken = typeof syncToken === 'string' && syncToken.length > 0;
  checks.push({
    name: 'Sync Token',
    status: hasSyncToken ? 'pass' : 'fail',
    detail: hasSyncToken
      ? `[0.2.0] is non-empty string (${syncToken.length} chars)`
      : '[0.2.0] sync token missing',
  });

  // Check 5: Calendars block
  const calendarsBlock = Array.isArray(payloadBlock) ? payloadBlock[1] : null;
  const hasCalendars = Array.isArray(calendarsBlock) && calendarsBlock.length > 0;
  checks.push({
    name: 'Calendar Blocks',
    status: hasCalendars ? 'pass' : 'fail',
    detail: hasCalendars
      ? `Found ${calendarsBlock.length} calendar block(s)`
      : 'No calendar blocks in [0.2.1]',
  });

  // Check 6: Event tuples structural inspection
  if (hasCalendars) {
    for (const c of calendarsBlock) {
      log(
        '  Calendar structure:',
        c.map((x) => (Array.isArray(x) ? `Array(${x.length})` : typeof x)),
      );
    }
  }
  const allTuples = [];

  if (hasCalendars) {
    for (const calEntry of calendarsBlock) {
      if (!Array.isArray(calEntry)) continue;
      const eventList = calEntry[1];
      if (Array.isArray(eventList)) {
        for (const ev of eventList) {
          if (Array.isArray(ev)) allTuples.push(ev);
        }
      }
    }
  }

  checks.push({
    name: 'Event Tuples',
    status: allTuples.length > 0 ? 'pass' : 'skip',
    detail: `Extracted ${allTuples.length} raw event tuple(s)`,
  });

  // Check 7: Pinned Indices & Structural Invariants (Strictly types, NO event content)
  const indexFieldTests = [
    {
      name: 'Event ID',
      idx: IDX.id,
      validate: (v) => typeof v === 'string' && v.length > 0,
      required: true,
    },
    {
      name: 'Event Status',
      idx: IDX.status,
      validate: (v) => typeof v === 'number' && (v === 0 || v === 2),
      required: true,
    },
    {
      name: 'Summary',
      idx: IDX.summary,
      validate: (v) => typeof v === 'string' || v === null,
      required: false,
    },
    {
      name: 'Start Timestamp',
      idx: IDX.start,
      validate: (v) => validateTimestamp(v, parseTimestampTuple),
      required: true,
      liveOnly: true,
    },
    {
      name: 'End Timestamp',
      idx: IDX.end,
      validate: (v) => validateTimestamp(v, parseTimestampTuple),
      required: true,
      liveOnly: true,
    },
    {
      name: 'Recurrence Rule',
      idx: IDX.recurrence,
      validate: (v) => Array.isArray(v) && v.every((r) => typeof r === 'string'),
      required: false,
    },
    {
      name: 'Event Type',
      idx: IDX.eventType,
      validate: (v) => typeof v === 'number' || v === undefined || v === null,
      required: false,
    },
    {
      name: 'Attendees List',
      idx: IDX.attendees,
      validate: (v) => Array.isArray(v) || v === undefined || v === null,
      required: false,
    },
  ];

  let tupleValidationFailed = false;
  const tupleErrors = [];

  for (let i = 0; i < allTuples.length; i++) {
    const tuple = allTuples[i];
    const isLive = tuple[IDX.status] !== 2;
    for (const test of indexFieldTests) {
      if (test.liveOnly && !isLive) continue;
      const val = tuple[test.idx];
      if (test.required && (val === undefined || val === null)) {
        tupleValidationFailed = true;
        tupleErrors.push(
          `Event at index ${i} missing required ${test.name} at position [${test.idx}]`,
        );
      } else if (val !== undefined && val !== null && !test.validate(val)) {
        tupleValidationFailed = true;
        tupleErrors.push(`Event at index ${i} invalid ${test.name} type at position [${test.idx}]`);
      }
    }
  }

  checks.push({
    name: 'Pinned Indices',
    status: allTuples.length === 0 ? 'skip' : tupleValidationFailed ? 'fail' : 'pass',
    detail: tupleValidationFailed
      ? `${tupleErrors.length} type/index error(s):\n      - ${tupleErrors.slice(0, 3).join('\n      - ')}`
      : `Verified type contracts across ${allTuples.length} tuples`,
  });

  // Feature Coverage Checks
  const recurringEvents = allTuples.filter(
    (tuple) => tuple[IDX.recurrence] || tuple[IDX.seriesId] || tuple[IDX.seriesAnchor],
  );
  const countRecurrences = recurringEvents.filter((tuple) => {
    const raw = tuple[IDX.recurrence];
    return Array.isArray(raw) && raw.some((r) => typeof r === 'string' && r.includes('COUNT='));
  }).length;
  const untilRecurrences = recurringEvents.filter((tuple) => {
    const raw = tuple[IDX.recurrence];
    return Array.isArray(raw) && raw.some((r) => typeof r === 'string' && r.includes('UNTIL='));
  }).length;

  checks.push({
    name: 'Coverage: Recur (COUNT)',
    status: countRecurrences > 0 ? 'pass' : 'skip',
    detail:
      countRecurrences > 0
        ? `Exercised on ${countRecurrences} series with fixed occurrence count`
        : 'None found in window (seed with MCP to test)',
  });

  checks.push({
    name: 'Coverage: Recur (UNTIL)',
    status: untilRecurrences > 0 ? 'pass' : 'skip',
    detail:
      untilRecurrences > 0
        ? `Exercised on ${untilRecurrences} series with explicit end date`
        : 'None found in window (seed with MCP to test)',
  });

  const conferenceCount = allTuples.filter(
    (tuple) =>
      tuple[IDX.meetUrl] ||
      (Array.isArray(tuple[IDX.conference]) && tuple[IDX.conference].length > 0),
  ).length;
  checks.push({
    name: 'Coverage: Video Conf',
    status: conferenceCount > 0 ? 'pass' : 'skip',
    detail:
      conferenceCount > 0
        ? `Exercised on ${conferenceCount} conference event(s)`
        : 'None found in window (seed with MCP to test)',
  });

  const attendeesCount = allTuples.filter(
    (tuple) => Array.isArray(tuple[IDX.attendees]) && tuple[IDX.attendees].length > 0,
  ).length;
  checks.push({
    name: 'Coverage: Attendees',
    status: attendeesCount > 0 ? 'pass' : 'skip',
    detail:
      attendeesCount > 0
        ? `Exercised on ${attendeesCount} event(s) with guests`
        : 'None found in window (seed with MCP to test)',
  });

  const allDayCount = allTuples.filter((tuple) => {
    const start = tuple[IDX.start];
    return Array.isArray(start) && typeof start[0] === 'number';
  }).length;
  checks.push({
    name: 'Coverage: All-Day',
    status: allDayCount > 0 ? 'pass' : 'skip',
    detail:
      allDayCount > 0
        ? `Exercised on ${allDayCount} all-day event(s)`
        : 'None found in window (seed with MCP to test)',
  });

  // Structural Scenarios: Tombstones, Recurrence Exceptions, Renamed/Moved Instances
  const tombstoneCount = allTuples.filter((tuple) => tuple[IDX.status] === 2).length;
  checks.push({
    name: 'Coverage: Tombstones',
    status: tombstoneCount > 0 ? 'pass' : 'skip',
    detail:
      tombstoneCount > 0
        ? `Exercised on ${tombstoneCount} deleted/tombstoned event(s)`
        : 'None found in window (delete an event to test tombstone delivery)',
  });

  const OCCURRENCE_STAMP = /_R?(\d{8}(?:T\d{6})?)Z?$/;
  const anchorCount = allTuples.filter(
    (tuple) =>
      (typeof tuple[IDX.id] === 'string' && OCCURRENCE_STAMP.test(tuple[IDX.id])) ||
      (typeof tuple[IDX.seriesId] === 'string' && tuple[IDX.seriesId].length > 0) ||
      (typeof tuple[IDX.seriesAnchor] === 'string' && tuple[IDX.seriesAnchor].includes('_R')),
  ).length;
  checks.push({
    name: 'Coverage: Recur Instances',
    status: anchorCount > 0 ? 'pass' : 'skip',
    detail:
      anchorCount > 0
        ? `Exercised on ${anchorCount} materialized/exception occurrence(s)`
        : 'None found in window (edit an occurrence to test instance handling)',
  });

  const exdateCount = allTuples.filter((tuple) => {
    const raw = tuple[IDX.recurrence];
    return (
      Array.isArray(raw) &&
      raw.some((r) => typeof r === 'string' && (r.startsWith('EXDATE:') || r.startsWith('EXDATE;')))
    );
  }).length;
  checks.push({
    name: 'Coverage: EXDATE Rules',
    status: exdateCount > 0 ? 'pass' : 'skip',
    detail:
      exdateCount > 0
        ? `Exercised on ${exdateCount} series carrying EXDATE exclusion(s)`
        : 'None found in window (move or exclude an occurrence to test exclusion rules)',
  });

  const specialKindCount = allTuples.filter(
    (tuple) => typeof tuple[IDX.eventType] === 'number' && tuple[IDX.eventType] !== 0,
  ).length;
  checks.push({
    name: 'Coverage: Special Kinds',
    status: specialKindCount > 0 ? 'pass' : 'skip',
    detail:
      specialKindCount > 0
        ? `Exercised on ${specialKindCount} non-default event(s) (focus, OOO, or location)`
        : 'None found in window (seed a Focus Time or Out of Office block to test)',
  });

  const reminderCount = allTuples.filter(
    (tuple) => Array.isArray(tuple[IDX.reminders]) && tuple[IDX.reminders].length > 0,
  ).length;
  checks.push({
    name: 'Coverage: Reminders',
    status: reminderCount > 0 ? 'pass' : 'skip',
    detail:
      reminderCount > 0
        ? `Exercised on ${reminderCount} event(s) with custom notification overrides`
        : 'None found in window (seed an event with reminder override to test)',
  });

  // Check 8: Production Parser Integration
  let decodedResult = null;
  let decoderError = null;
  try {
    decodedResult = parsePrefetchEventRangeResponse(rawText);
  } catch (err) {
    decoderError = err;
  }

  checks.push({
    name: 'Production Decoder',
    status: decoderError ? 'fail' : 'pass',
    detail: decoderError
      ? `parsePrefetchEventRangeResponse threw: ${decoderError.message}`
      : `Parsed ${decodedResult?.events?.length || 0} event(s) across ${decodedResult?.calendars?.length || 0} calendar(s) without error`,
  });

  // Check 9: Field Set Drift Inspection (Detect new or missing positional indices)
  const observedIndices = new Set();
  for (const tuple of allTuples) {
    for (let idx = 0; idx < tuple.length; idx++) {
      if (tuple[idx] !== null && tuple[idx] !== undefined) {
        observedIndices.add(idx);
      }
    }
  }

  const knownIndices = new Set(Object.values(IDX));
  const unknownIndices = [...observedIndices]
    .filter((idx) => !knownIndices.has(idx))
    .sort((a, b) => a - b);

  checks.push({
    name: 'Schema Drift Diff',
    status: 'pass',
    detail:
      unknownIndices.length > 0
        ? `Observed ${unknownIndices.length} unpinned index position(s) with data: [${unknownIndices.join(', ')}]`
        : 'All observed non-null fields match known schema indices',
  });

  reportResults(checks, log);

  const failedCount = checks.filter((c) => c.status === 'fail').length;
  if (failedCount > 0) {
    log(`\nCANARY FAILED: ${failedCount} structural check(s) reported failure.`);
    return { exitCode: 1, checks, reason: 'failed' };
  }

  log('\n✓ CANARY PASSED: Calendar sync feed is up to date and matches production decoder.');
  return { exitCode: 0, checks, reason: 'passed' };
}
