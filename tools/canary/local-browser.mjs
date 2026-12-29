/**
 * local-browser.mjs
 *
 * The local path for the canary driver: a Chrome or Chromium the caller started with
 * `--remote-debugging-port` on a dedicated `--user-data-dir` that is signed in as the burner. The
 * browser already holds that session, so nothing here signs in.
 *
 * Reaching a page's socket is the checks' own `connectToPage`, which lists `/json/list` and dials
 * the `webSocketDebuggerUrl` the browser answered with. Opening a page has no equivalent there: a
 * local browser has whatever tabs the caller left, and a check attaches to a page and never opens
 * one itself, so `openLocalPages` creates the missing page over the DevTools HTTP endpoint and
 * waits for it to load. Chromium answers `/json/new` to a `PUT` only.
 */
import { URL } from 'node:url';
import { rewriteWebSocketUrl, selectPageTarget, waitForPageLoad } from './checks/calendar-sync.mjs';

const noop = () => {};

/** The DevTools HTTP path that opens a page in a local browser. */
export const NEW_PAGE_PATH = '/json/new';

/** How long the socket to a newly opened page may take to open. */
const SOCKET_OPEN_TIMEOUT_MS = 10_000;

/** How long a newly opened page may take to reach `complete`. */
const PAGE_LOAD_TIMEOUT_MS = 45_000;

/** Resolves once the page's socket is open, and rejects with its own wording if it never is. */
function openSocket(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    let socket;
    try {
      socket = new globalThis.WebSocket(url);
    } catch {
      reject(new Error('the page socket could not be opened'));
      return;
    }

    const timer = setTimeout(
      () => reject(new Error(`the socket did not open within ${timeoutMs / 1000}s`)),
      timeoutMs,
    );
    timer.unref?.();

    socket.onopen = () => {
      clearTimeout(timer);
      resolve(socket);
    };
    socket.onerror = () => {
      clearTimeout(timer);
      reject(new Error('the page socket could not be opened'));
    };
  });
}

/** The browser's page targets, or a throw the caller reports as an unreachable endpoint. */
export async function listLocalPages(endpoint) {
  const res = await globalThis.fetch(`${endpoint}/json/list`);
  const targets = await res.json();
  return Array.isArray(targets) ? targets.filter((target) => target.type === 'page') : [];
}

/**
 * Opens one page in a local browser and waits for it to load.
 *
 * The reply carries the new page's own `webSocketDebuggerUrl`, which is dialled on the endpoint the
 * list came from. The socket is closed again once the load wait is over: the checks open their own.
 */
export async function openLocalPage(
  endpoint,
  pageUrl,
  { loadTimeoutMs = PAGE_LOAD_TIMEOUT_MS, socketTimeoutMs = SOCKET_OPEN_TIMEOUT_MS } = {},
) {
  const res = await globalThis.fetch(`${endpoint}${NEW_PAGE_PATH}?${encodeURIComponent(pageUrl)}`, {
    method: 'PUT',
  });
  if (!res.ok) {
    throw new Error(`the browser answered /json/new with HTTP ${res.status}`);
  }
  const target = await res.json();
  if (!target?.webSocketDebuggerUrl) {
    throw new Error(`the browser opened no page for ${new URL(pageUrl).host}`);
  }

  const socket = await openSocket(
    rewriteWebSocketUrl(target.webSocketDebuggerUrl, endpoint),
    socketTimeoutMs,
  );
  try {
    return await waitForPageLoad(socket, { timeoutMs: loadTimeoutMs });
  } finally {
    socket.close();
  }
}

/**
 * Opens the pages the checks attach to in a local browser and waits for each to load.
 *
 * A page already open on the host is reused rather than duplicated, which is what leaves a
 * half-finished sign-in alone. A page that never finishes loading is reported and left to the
 * checks, which judge a half-loaded page as `page-not-ready` rather than as drift.
 */
export async function openLocalPages({
  endpoint,
  pages = [],
  log = noop,
  logError = noop,
  loadTimeoutMs = PAGE_LOAD_TIMEOUT_MS,
  socketTimeoutMs = SOCKET_OPEN_TIMEOUT_MS,
} = {}) {
  const summary = [];
  for (const pageUrl of pages) {
    const pageHost = new URL(pageUrl).host;
    const started = Date.now();

    let existing;
    try {
      existing = selectPageTarget(await listLocalPages(endpoint), { pageHost });
    } catch (err) {
      logError(`✗ Cannot list the browser's pages on ${new URL(endpoint).host}: ${err.message}`);
      return summary;
    }

    if (existing) {
      log(`✓ ${pageHost} is already open in the browser`);
      summary.push({ pageHost, created: false, loaded: true });
      continue;
    }

    let result;
    try {
      result = await openLocalPage(endpoint, pageUrl, { loadTimeoutMs, socketTimeoutMs });
    } catch (err) {
      logError(`✗ Cannot open ${pageHost} in the browser: ${err.message}`);
      summary.push({ pageHost, created: false, loaded: false });
      return summary;
    }

    if (result.loaded) {
      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      log(`✓ Opened ${pageHost} in the browser and waited ${seconds}s for it to load`);
    } else {
      logError(`✗ ${pageHost} did not finish loading: ${result.message}`);
    }
    summary.push({ pageHost, created: true, loaded: result.loaded });
  }
  return summary;
}
