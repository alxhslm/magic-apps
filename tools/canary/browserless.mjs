/**
 * browserless.mjs
 *
 * The cloud path for the canary driver. Browserless provisions a browser per CDP connection and
 * hands it out at its own WebSocket endpoint: there is no `/json/list` to fetch and no page socket
 * to dial, so pages are reached through the browser-level socket instead. The driver lists the
 * browser's targets, attaches to the one a check needs as a flattened session, and sends that
 * page's commands down the same socket.
 *
 * One connection serves the whole run. Every connection provisions a fresh browser with its own
 * cookie jar and bills units on its own, so a second connection would not see the first one's
 * pages and would sign the burner in again.
 *
 * The browser is on Browserless's stealth route with a macOS identity, and the burner is signed
 * in fresh on each run through the 1Password service account connected to Browserless (see
 * `sign-in.mjs`). A saved cloud profile is not used: Google binds a session to the browser that
 * signed in, so cookies captured from another browser land on the account chooser. The stealth
 * route and the macOS identity are what stop Google refusing the sign-in as an insecure browser.
 *
 * The token signs in to the burner account's browser, so it stays inside the connection URL this
 * module builds: nothing here returns, logs or throws the URL, and `createRedactor` masks the
 * token, its URL-encoded form and any `token=` query value out of every line the driver prints.
 *
 * "Cloud browser" in `docs/developer-guidelines/canaries.md` covers the cloud path this module
 * implements, and "Signing in to a cloud run" the 1Password sign-in it needs.
 */
import { URL } from 'node:url';
import {
  ArgumentError,
  redirectedToSignIn,
  selectPageTarget,
  targetHost,
  waitForPageLoad,
} from './checks/calendar-sync.mjs';
import { SIGN_IN_ORIGIN, createPageClient, signInWithOnePassword } from './sign-in.mjs';

const noop = () => {};

/** The shared-fleet host the driver connects to. Any region works with any account. */
export const DEFAULT_CLOUD_HOST = 'production-sfo.browserless.io';

/** The Browserless API token environment variable. */
export const BROWSERLESS_TOKEN_ENV = 'BROWSERLESS_TOKEN';

/** The connected 1Password service account the sign-in uses. */
export const BROWSERLESS_INTEGRATION_ENV = 'BROWSERLESS_INTEGRATION_ID';

/** The `Vault/Item` path of the burner's 1Password login item. */
export const CANARY_OP_ITEM_ENV = 'CANARY_OP_ITEM';

/**
 * The CDP path on that host. `/stealth` hands back a hardened browser; the plain `/chromium` one is
 * refused by Google's sign-in as an insecure browser.
 */
export const CLOUD_BROWSER_PATH = '/stealth';

/** The OS identity the session presents, which Google's sign-in accepts where a Linux one is refused. */
export const CLOUD_EMULATION_OS = 'macos';

/** What a masked credential reads as. */
export const REDACTED = '[redacted]';

/** How long the browser socket may take to open. */
const SOCKET_OPEN_TIMEOUT_MS = 20_000;

/** How long one browser-level CDP command may take. */
const COMMAND_TIMEOUT_MS = 30_000;

/** How long a page the driver opened may take to reach `complete`. */
const PAGE_LOAD_TIMEOUT_MS = 45_000;

/** How long the driver waits for `Browser.close` before closing the socket anyway. */
const CLOSE_TIMEOUT_MS = 2_000;

// ---------------------------------------------------------------------------
// The credential
// ---------------------------------------------------------------------------

/**
 * Builds the connection URL for one cloud browser: the stealth route, the token, the 1Password
 * integration and the macOS identity.
 *
 * `?integrationId=<id>` is what lets `Browserless.loadSecret` resolve the burner's login fields
 * from 1Password, and `?emulationOs=macos` what keeps Google's sign-in from refusing the browser.
 * `?profile=` is not used: Google rejects cookies restored from another browser. The URL is the
 * only place the token is spelled; callers keep it out of every message they print.
 */
export function buildCloudUrl({ token, integrationId = '', host = DEFAULT_CLOUD_HOST } = {}) {
  if (!token) {
    throw new ArgumentError(
      `${BROWSERLESS_TOKEN_ENV} is not set. Export the Browserless API token before a cloud run.`,
    );
  }
  const url = new URL(CLOUD_BROWSER_PATH, `wss://${host}`);
  url.searchParams.set('token', token);
  if (integrationId) url.searchParams.set('integrationId', integrationId);
  url.searchParams.set('emulationOs', CLOUD_EMULATION_OS);
  return url.toString();
}

/**
 * Masks credentials out of a line before a driver prints it.
 *
 * Two things are masked: every value given here and its URL-encoded form, since a token with
 * reserved characters is spelled differently in a query string, and any `token=` query value,
 * which covers a URL that reached an error message this driver did not format.
 */
export function createRedactor(...secrets) {
  const values = [
    ...new Set(secrets.filter((value) => typeof value === 'string' && value)),
  ].flatMap((secret) => [secret, encodeURIComponent(secret)]);
  // Longest first, so the encoded form is not left half-masked by the shorter one.
  values.sort((a, b) => b.length - a.length);

  return (text) => {
    let out = String(text ?? '').replace(/([?&]token=)[^&\s"'<>]+/gi, `$1${REDACTED}`);
    for (const value of values) out = out.split(value).join(REDACTED);
    return out;
  };
}

/**
 * The vendor host of a connection URL, or a refusal that names no part of it.
 *
 * A malformed URL fails to parse with the whole URL in the error message, which is the token, so
 * this reads the host itself and says only that the URL could not be read.
 */
function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    throw new ArgumentError('the Browserless connection URL could not be read');
  }
}

/** Wraps a writer so every line through it is redacted. */
export function redactingWriter(write, redact) {
  return (...args) =>
    write(...args.map((arg) => redact(typeof arg === 'string' ? arg : String(arg))));
}

// ---------------------------------------------------------------------------
// The browser socket
// ---------------------------------------------------------------------------

/** Resolves once the socket is open, and rejects with this module's own wording if it never is. */
function openWebSocket(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    let socket;
    try {
      socket = new globalThis.WebSocket(url);
    } catch {
      reject(new Error('the Browserless socket could not be opened'));
      return;
    }

    const timer = setTimeout(
      () => reject(new Error(`the Browserless socket did not open within ${timeoutMs / 1000}s`)),
      timeoutMs,
    );
    timer.unref?.();

    socket.onopen = () => {
      clearTimeout(timer);
      resolve(socket);
    };
    socket.onerror = () => {
      clearTimeout(timer);
      reject(new Error('the Browserless socket could not be opened'));
    };
  });
}

/**
 * One Browserless session: the browser-level socket and the pages attached to it.
 *
 * A browser-level command is matched to its reply by id. A page command carries the flattened
 * session id it was sent on, and its reply carries the same one, so one socket can serve the
 * whole run without the pages' replies crossing. `Browser.close` at the end releases the vendor's
 * browser now rather than leaving it to its own timeout, which would hold a concurrency slot for
 * the rest of the plan's session cap.
 */
export function createCloudBrowser({
  url,
  host = hostOf(url),
  openTimeoutMs = SOCKET_OPEN_TIMEOUT_MS,
  commandTimeoutMs = COMMAND_TIMEOUT_MS,
  closeTimeoutMs = CLOSE_TIMEOUT_MS,
} = {}) {
  let socket = null;
  let opening = null;
  let ended = false;
  let openedOnce = false;
  let nextId = 1;
  const pending = new Map();
  const sessions = new Map();

  /** Ends every wait the socket owes and tells the attached pages their session is gone. */
  function end(message) {
    if (ended) return;
    ended = true;
    socket = null;
    for (const wait of pending.values()) {
      clearTimeout(wait.timer);
      wait.reject(new Error(message));
    }
    pending.clear();
    for (const handler of [...sessions.values()]) handler({ closed: true, message });
    sessions.clear();
  }

  function onMessage(event) {
    let message;
    try {
      message = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data));
    } catch {
      return;
    }
    if (message.sessionId) {
      sessions.get(message.sessionId)?.(message);
      return;
    }
    if (message.id === undefined) return;
    const wait = pending.get(message.id);
    if (!wait) return;
    pending.delete(message.id);
    clearTimeout(wait.timer);
    if (message.error) wait.reject(new Error(`${wait.method} failed: ${message.error.message}`));
    else wait.resolve(message.result ?? {});
  }

  async function open() {
    const opened = await openWebSocket(url, openTimeoutMs);
    socket = opened;
    openedOnce = true;
    opened.addEventListener('message', onMessage);
    opened.addEventListener('close', () => end('the Browserless session closed'));
    opened.addEventListener('error', () => end('the Browserless session failed'));
    return opened;
  }

  /** The open socket, opening it once for the run. */
  async function connect() {
    if (socket) return socket;
    if (ended) throw new Error('the Browserless session has ended');
    // One attempt for the whole run: a token or unit problem does not fix itself between checks.
    opening ??= open();
    return opening;
  }

  /** One browser-level CDP command. */
  async function command(method, params = {}) {
    const ws = await connect();
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method} timed out after ${commandTimeoutMs / 1000}s`));
      }, commandTimeoutMs);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer, method });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch {
        pending.delete(id);
        clearTimeout(timer);
        reject(new Error(`${method} could not be sent`));
      }
    });
  }

  /**
   * A page socket over the browser socket, of the shape the checks already use.
   *
   * `sendCdp` writes `{ id, method, params }` and listens for a message with the same id, so a
   * page socket here adds the session id to each command it sends and hands that session's
   * replies back as message events. Closing it detaches the page and leaves the browser and every
   * other page running.
   */
  function pageSocket(sessionId) {
    const listeners = { message: new Set(), close: new Set(), error: new Set() };
    let detached = false;

    const emit = (type, event) => {
      for (const handler of [...listeners[type]]) handler(event);
    };

    sessions.set(sessionId, (message) => {
      if (message.closed) {
        emit('close', {});
        return;
      }
      emit('message', { data: JSON.stringify(message) });
    });

    return {
      addEventListener(type, handler) {
        listeners[type]?.add(handler);
      },
      removeEventListener(type, handler) {
        listeners[type]?.delete(handler);
      },
      send(data) {
        if (detached) throw new Error('the page session has been detached');
        if (!socket) throw new Error('the Browserless session has ended');
        socket.send(JSON.stringify({ ...JSON.parse(String(data)), sessionId }));
      },
      close() {
        if (detached) return;
        detached = true;
        sessions.delete(sessionId);
        command('Target.detachFromTarget', { sessionId }).catch(() => {});
      },
    };
  }

  return {
    host,

    /** Whether a browser socket has been open at any point in this run. */
    hadSession: () => openedOnce,

    /** Whether the session is over: the vendor closed it, or this run did. */
    ended: () => ended,

    /** Whether a browser socket is open right now. */
    connected: () => Boolean(socket),

    /**
     * The browser's page targets, in the shape a target list from `/json/list` arrives in.
     *
     * Every target is named by its URL host wherever it is logged: a target's title holds the
     * signed-in account's address.
     */
    async listPages() {
      const { targetInfos = [] } = await command('Target.getTargets');
      return targetInfos
        .filter((target) => target.type === 'page')
        .map(({ type, title, url, targetId }) => ({ type, title, url, targetId }));
    },

    /** Opens a CDP session on one page of this browser and returns a socket for it. */
    async attach(targetId) {
      const { sessionId } = await command('Target.attachToTarget', { targetId, flatten: true });
      if (!sessionId) throw new Error('the browser opened no CDP session for the page');
      return pageSocket(sessionId);
    },

    /** Opens a page in this browser and returns its target id. */
    async openPage(pageUrl) {
      const { targetId } = await command('Target.createTarget', { url: pageUrl });
      if (!targetId) throw new Error(`the browser opened no target for ${new URL(pageUrl).host}`);
      return targetId;
    },

    /** Closes one page, leaving the browser and every other page running. */
    async closePage(targetId) {
      await command('Target.closeTarget', { targetId });
    },

    /** Runs one browser-level CDP command, which is what opening and listing pages needs. */
    command,

    /** Ends the vendor's session: `Browser.close`, then the socket. */
    async close() {
      const ws = socket;
      if (ws) {
        await Promise.race([
          command('Browser.close').catch(() => {}),
          new Promise((resolve) => {
            const timer = setTimeout(resolve, closeTimeoutMs);
            timer.unref?.();
          }),
        ]);
        try {
          ws.close();
        } catch {
          // The vendor ended the session first, which is what closing it was for.
        }
      }
      end('the run finished');
    },
  };
}

// ---------------------------------------------------------------------------
// The connector the driver hands the checks
// ---------------------------------------------------------------------------

/**
 * The cloud stand-in for the driver's local CDP connector.
 *
 * `url` is the connection URL `buildCloudUrl` built, token and all, and it stays inside the
 * browser socket: every line here names `host`, never the URL. `connectToPage` answers what
 * `connectToPage` in `calendar-sync.mjs` answers, so the checks and the transports take it
 * without knowing which browser they reached: `{ ws, host }` for a page on the host a check asked
 * for, or the `transportError` the driver reports. The endpoint and the `where` wording the shared
 * factories compute describe a local CDP port, so both are ignored here and the vendor's host is
 * the one named.
 *
 * `openPages` is what makes a fresh cloud session usable: a new browser has no tabs, so the two
 * pages every check attaches to are created over CDP and waited for before the checks run. A page
 * already open in the session is left alone.
 */
export function createCloudConnector({
  url,
  targetMatch = '',
  opItem = '',
  signInTimeoutMs,
  log = noop,
  logError = noop,
  loadTimeoutMs = PAGE_LOAD_TIMEOUT_MS,
} = {}) {
  const host = hostOf(url);
  const browser = createCloudBrowser({ url, host });

  /**
   * Signs the burner in through 1Password, in a page of this session.
   *
   * The sign-in page is opened, worked through and closed again, so the checks see only the
   * calendar and mail pages. A failure is reported and returned rather than thrown: the checks
   * then report Google's sign-in page as `auth-expired`, which is what a reader acts on.
   */
  async function signIn({
    item = opItem,
    log: runLog = log,
    logError: runLogError = logError,
  } = {}) {
    let targetId;
    let socket;
    try {
      targetId = await browser.openPage(SIGN_IN_ORIGIN);
      socket = await browser.attach(targetId);
      await signInWithOnePassword(createPageClient(socket), {
        item,
        log: runLog,
        timeoutMs: signInTimeoutMs,
      });
      return { ok: true };
    } catch (err) {
      runLogError(`✗ The 1Password sign-in did not complete: ${err.message}`);
      return { ok: false, error: err.message };
    } finally {
      socket?.close();
      if (targetId) await browser.closePage(targetId).catch(() => {});
    }
  }

  /**
   * Why a browser-level command never answered.
   *
   * A socket that has been open and is gone is a session the vendor ended, which is a different
   * next step from a socket that never opened at all: that one is the token, the network or the
   * account's units. A command on a socket that is still open is a page that stopped answering.
   */
  const unreachableReason = () => {
    if (browser.connected()) return 'cdp-socket';
    return browser.hadSession() ? 'cloud-session-closed' : 'cdp-unreachable';
  };

  async function connectToPage({
    pageHost,
    noTargetReason,
    targetMatch: match = targetMatch,
    log: checkLog = noop,
    logError: checkLogError = noop,
  }) {
    checkLog(`Connecting to the Browserless browser on ${host}...`);

    let pages;
    try {
      pages = await browser.listPages();
    } catch (err) {
      checkLogError(`✗ Cannot reach the Browserless browser on ${host}: ${err.message}`);
      return { transportError: unreachableReason() };
    }

    const page = selectPageTarget(pages, { pageHost, targetMatch: match });
    if (!page) {
      checkLogError(`✗ No active ${pageHost} target found on the Browserless browser at ${host}.`);
      checkLogError('  Found targets:');
      for (const target of pages) checkLogError(`  - [${target.type}] ${targetHost(target)}`);
      if (redirectedToSignIn(pages, pageHost)) {
        checkLogError(
          `✗ The ${pageHost} page is on accounts.google.com: Google sent it to sign in.`,
        );
        return { transportError: 'auth-expired' };
      }
      return { transportError: noTargetReason };
    }

    checkLog(`✓ Attached to page at ${targetHost(page)}`);

    try {
      return { ws: await browser.attach(page.targetId), host };
    } catch (err) {
      checkLogError(`✗ Cannot open a CDP session on the ${pageHost} page: ${err.message}`);
      return { transportError: unreachableReason() };
    }
  }

  /**
   * Opens the calendar and mail pages in the session and waits for each to load.
   *
   * `pages` is the list the driver wants open, since a fresh session has no tabs. A page that
   * already exists on the host is reused rather than duplicated. A page that never finishes
   * loading is reported and left to the checks, which judge a half-loaded page as
   * `page-not-ready` rather than as drift.
   */
  async function openPages({
    pages = [],
    log: runLog = log,
    logError: runLogError = logError,
  } = {}) {
    const summary = [];
    for (const pageUrl of pages) {
      const pageHost = new URL(pageUrl).host;
      const started = Date.now();

      let existing;
      try {
        existing = selectPageTarget(await browser.listPages(), { pageHost });
      } catch (err) {
        runLogError(`✗ Cannot list the Browserless browser's pages: ${err.message}`);
        return summary;
      }

      if (existing) {
        runLog(`✓ ${pageHost} is already open in the session`);
        summary.push({ pageHost, created: false, loaded: true });
        continue;
      }

      let socket;
      try {
        socket = await browser.attach(await browser.openPage(pageUrl));
      } catch (err) {
        runLogError(`✗ Cannot open ${pageHost} in the Browserless session: ${err.message}`);
        summary.push({ pageHost, created: false, loaded: false });
        return summary;
      }

      const { loaded, message } = await waitForPageLoad(socket, { timeoutMs: loadTimeoutMs });
      socket.close();

      if (loaded) {
        const seconds = ((Date.now() - started) / 1000).toFixed(1);
        runLog(`✓ Opened ${pageHost} in the session and waited ${seconds}s for it to load`);
      } else {
        runLogError(`✗ ${pageHost} did not finish loading: ${message}`);
      }
      summary.push({ pageHost, created: true, loaded });
    }
    return summary;
  }

  return {
    host,
    signIn,
    connectToPage,
    openPages,
    /** Whether a cloud session that was open has ended, which no re-run of a check can recover. */
    sessionEnded: () => browser.hadSession() && !browser.connected(),
    close: () => browser.close(),
  };
}
