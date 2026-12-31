import { BrowserWindow, nativeTheme } from 'electron';
import { getGoogleSurfaceColor } from '@magic-apps/core';
import { createLogger } from '@magic-apps/core/logger';
import type { CalendarAccount } from '../owners/accounts/accounts.js';
import { CALENDAR_BASE_URL } from '../../lib/constants.js';
import { getEditorCss } from '../../lib/calendar-css.js';
import { domSelector } from '../../lib/dom-labels.js';
import { isInternalUrl, openExternalUrl, type LinksSettingsStore } from '../platform/links.js';

const log = createLogger('EventEditWindow');

/**
 * Google's title field, named in `dom-labels.json` beside the other hooks.
 *
 * Three things depend on it: the editor's header rule, this window's title, and the signal
 * that closes the window. It is the one node that exists for as long as the editor is open,
 * which is why it is the marker rather than the route: the editor also closes without
 * navigating.
 */
const TITLE_FIELD = domSelector('eventTitle');

/** The windows that are open, so a second request for the same event focuses the first. */
const openWindows = new Map<string, BrowserWindow>();

/**
 * The new-event windows, which have no id to key them by.
 *
 * They are not deduped, because two Create gestures are two drafts, but they are still held:
 * a window nothing references is one the collector may close.
 */
const untitledWindows = new Set<BrowserWindow>();

/**
 * What this window adds to the shared editor text.
 *
 * It paints Google's surface, because it has no vibrancy behind it to show: the window is
 * an opaque panel and the desktop is not part of what it displays. Not `html`: Google's
 * surface token is defined lower down, so the fallback would paint the canvas white behind
 * a dark form. The window's own background colour covers what `body` does not.
 *
 * It also hides the three pieces of chrome this window has no use for: the apps launcher,
 * the companion rail, and the top navigation strip that switches between Calendar and
 * Tasks. The account's view hides those through the app's stylesheet and its settings; this
 * window carries no preload and no stylesheet, so it hides them itself. The navigation
 * strip is the one Google marks only by role, so it is hidden by role here.
 */
const POPOUT_CHROME_CSS = `
  body,
  body > div:has([role="main"]) {
    background-color: var(--gm3-sys-color-surface, #fff) !important;
  }
  #gbwa { display: none !important; }
  ${domSelector('sidePanel')}:not(:has(iframe)) { display: none !important; }
  div[role="navigation"] { display: none !important; }
`;

export interface EventEditWindowOptions {
  /** The event to edit, or nothing for a new one. */
  eid?: string;
  /** A custom URL to load instead of the eventedit route. */
  url?: string;
  partition: string;
  accountIndex: number;
  /** The account's address, for the window title. */
  email?: string;
  /** The account, so an external link opens in its browser profile. */
  account?: CalendarAccount;
  /** Whether the account still exists; a removed one must not have its profile used. */
  isAccountCurrent?: () => boolean;
  /** The settings link routing reads, so an external link opens as configured. */
  settingsStore: LinksSettingsStore;
}

/**
 * The ids Google's editor will not load.
 *
 * A task carries `ttb_<id>` from the grid chip and `tasks_<id>` from the detail panel and
 * the event cache, and a working location carries `_WL_<id>`. The editor answers all three
 * with an error page, so they are dropped rather than opened into a window that cannot show
 * anything.
 */
const UNEDITABLE_EID = /^(?:ttb_|_WL_|tasks_)/;

/** Whether this event can be edited at all. */
export function isEditableEid(eid: string | undefined): boolean {
  return !eid || !UNEDITABLE_EID.test(eid);
}

/**
 * Names the window after what is being edited, in the shape Gmail's compose window uses:
 * the name, the account, the product.
 *
 * The name is read from the editor's own title field and re-read on every keystroke, so
 * the window follows the event as it is renamed rather than freezing on what it was
 * called when it opened. The timer is there because Google rewrites the page title itself
 * as the editor settles, and the last writer wins.
 *
 * Re-running it replaces the previous timer, so a reload cannot leave two of them writing
 * the title.
 */
function titleScript(fallback: string, email: string | undefined): string {
  const suffix = email ? ` - ${email} - Google Calendar` : ' - Google Calendar';
  return `
    (() => {
      const SUFFIX = ${JSON.stringify(suffix)};
      const FALLBACK = ${JSON.stringify(fallback)};
      const apply = () => {
        const name = (document.querySelector(${JSON.stringify(TITLE_FIELD)})?.value ?? '').trim() || FALLBACK;
        const next = name + SUFFIX;
        if (document.title !== next) document.title = next;
      };
      apply();
      document.addEventListener('input', apply, true);
      clearInterval(window.__magicalTitleTimer);
      window.__magicalTitleTimer = setInterval(apply, 1000);
    })();
  `;
}

/**
 * Closes the window when the editor goes away.
 *
 * Cancel, Save and the editor's ✕ all end the editor without closing the window, which
 * would leave a Calendar page behind in a window opened for one event.
 *
 * The wait is bounded. An id Google no longer resolves, or a sign-in it refuses, never
 * produces the field at all, and an unbounded wait would leave a window on an error page
 * polling with nothing to dismiss it. After the bound the window closes.
 *
 * Leaving the editor's route is watched as well, and closes the window at once: Cancel, Save
 * and the ✕ all navigate back to the calendar, and waiting for the field to disappear instead
 * would paint the grid behind the closing window for the length of the re-check.
 *
 * The field's absence is re-checked before closing, because a re-render can drop it for a
 * frame; closing on that would throw away a draft.
 */
const CLOSE_WITH_EDITOR_SCRIPT = `(() => {
  if (window.__magicalCloseWatch) return;
  window.__magicalCloseWatch = true;
  const FIELD = ${JSON.stringify(TITLE_FIELD)};
  const ROUTE = '/r/eventedit';
  const MAX_TICKS = 40;
  let ticks = 0;
  const leftTheEditor = () => !location.pathname.includes(ROUTE);
  const closeOnRoute = () => {
    if (leftTheEditor()) window.close();
  };
  // Google closes the editor with pushState, which fires no event, so the call itself is
  // wrapped: the window closes in the same turn as the route change rather than a frame
  // later with the calendar painted behind it.
  const wrapHistory = (name) => {
    const original = history[name];
    if (typeof original !== 'function' || original.magicalWrapped) return;
    const wrapped = function (...args) {
      const result = original.apply(this, args);
      closeOnRoute();
      return result;
    };
    wrapped.magicalWrapped = true;
    history[name] = wrapped;
  };
  wrapHistory('pushState');
  wrapHistory('replaceState');
  window.addEventListener('popstate', closeOnRoute);
  window.addEventListener('hashchange', closeOnRoute);
  // A backstop for a route change that goes through neither, cheap enough to leave running.
  setInterval(closeOnRoute, 250);
  const observe = () => {
    const observer = new MutationObserver(() => {
      if (document.querySelector(FIELD)) return;
      // Longer than the 488ms Calendar's own route redraw was measured at, so a redraw
      // cannot be mistaken for the editor closing.
      setTimeout(() => {
        if (document.querySelector(FIELD)) return;
        window.close();
      }, 1500);
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
  };
  const watch = () => {
    if (document.querySelector(FIELD)) return observe();
    if (++ticks > MAX_TICKS) {
      window.close();
      return;
    }
    setTimeout(watch, 300);
  };
  watch();
})();`;

/**
 * Google's own event editor, in a window of its own.
 *
 * The editor is a full-page route rather than a popover, so this window needs no styling
 * of its own: it loads the page and the page fills it. That is what makes it cheaper than
 * hosting the detail panel in a window, which had to be lifted out of the grid it is
 * positioned against and then kept there as Google rebuilt its header.
 *
 * The account's session partition is what signs it in. No preload, so the window carries
 * none of the app's injected controls, and the modifier-click that opens one cannot fire
 * inside it.
 *
 * With no eid it opens the new-event editor. Two windows are never opened for the same
 * event: the second request focuses the first, because both the modifier-click and a
 * blocked reveal can ask for the same one.
 *
 * A save here does not refresh the account's own view; the poll picks the change up on
 * its next pass, which is the same path a change made on another device takes.
 */
export function openEventEditWindow(options: EventEditWindowOptions): BrowserWindow {
  const { eid, partition, accountIndex, email, account, settingsStore } = options;
  const base = `${CALENDAR_BASE_URL}/calendar/u/${accountIndex}/r/eventedit`;
  const url = options.url ?? (eid ? `${base}/${encodeURIComponent(eid)}` : base);
  const closeWithEditor = options.url === undefined;

  // Only events are deduped. Two new-event editors are two drafts, and there is no id to
  // tell them apart.
  const key = eid ? `${partition}\u0000${eid}` : null;
  const existing = key ? openWindows.get(key) : undefined;
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore();
    existing.focus();
    return existing;
  }

  const window = new BrowserWindow({
    // The editor lays itself out at about 1035 wide and clips below that, measured on a
    // live account, so the floor is that width rather than a comfortable guess.
    width: 1080,
    height: 880,
    minWidth: 1040,
    minHeight: 600,
    backgroundColor: getGoogleSurfaceColor(nativeTheme.shouldUseDarkColors),
    webPreferences: {
      partition,
      contextIsolation: true,
      nodeIntegration: false,
      // The same fields the account's view offers: title, description and location.
      spellcheck: true,
    },
  });

  if (key) openWindows.set(key, window);
  else untitledWindows.add(window);
  window.on('closed', () => {
    untitledWindows.delete(window);
    if (key && openWindows.get(key) === window) openWindows.delete(key);
  });

  // An opaque window paints a literal colour, so it has to follow the theme itself.
  const applyBackground = (): void => {
    if (window.isDestroyed()) return;
    window.setBackgroundColor(getGoogleSurfaceColor(nativeTheme.shouldUseDarkColors));
  };
  nativeTheme.on('updated', applyBackground);
  window.on('closed', () => nativeTheme.off('updated', applyBackground));

  // At navigation commit, not `did-finish-load`: the page is styled before its first paint,
  // so the chrome this window hides never appears.
  window.webContents.on('did-navigate', () => {
    void window.webContents
      .insertCSS(`${POPOUT_CHROME_CSS}\n${getEditorCss()}`, { cssOrigin: 'user' })
      .catch((err) => log.warn('Could not inject the editor CSS:', err));
  });

  window.webContents.on('did-finish-load', () => {
    const fallback = eid ? 'Event' : 'Create event';
    void window.webContents.executeJavaScript(titleScript(fallback, email)).catch(() => {});
    if (closeWithEditor) {
      void window.webContents.executeJavaScript(CLOSE_WITH_EDITOR_SCRIPT).catch(() => {});
    }
  });

  // The editor's own links are not this window's job. Same split as the account's view: a
  // Google page opens in place, anything else goes to the browser rather than replacing the
  // editor with a page it cannot show.
  const openBrowserLink = (target: string): void => {
    if (options.isAccountCurrent && !options.isAccountCurrent()) {
      log.warn('Edit window dropped an external link after its account was removed');
      return;
    }
    void openExternalUrl(target, settingsStore, account);
  };
  window.webContents.setWindowOpenHandler(({ url: target }) => {
    if (isInternalUrl(target)) return { action: 'allow' };
    openBrowserLink(target);
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (event, target) => {
    if (isInternalUrl(target)) return;
    event.preventDefault();
    openBrowserLink(target);
    log.info('Edit window sent a navigation to the browser');
  });

  void window.loadURL(url).catch((err) => log.warn('Edit window failed to load:', err));
  log.info('Opened an event editor window');
  return window;
}
