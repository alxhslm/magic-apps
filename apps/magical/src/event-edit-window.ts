import { BrowserWindow, nativeTheme } from 'electron';
import { getGoogleSurfaceColor } from '@magic-apps/core';
import { createLogger } from '@magic-apps/core/logger';
import { CALENDAR_BASE_URL } from './constants.js';
import { getEditorCss } from './calendar-css.js';
import { domSelector } from './dom-labels.js';

const log = createLogger('EventEditWindow');

/**
 * What this window adds to the shared editor text.
 *
 * It paints Google's surface, because it has no vibrancy behind it to show: the window is
 * an opaque panel and the desktop is not part of what it displays. Not `html`: Google's
 * surface token is defined lower down, so the fallback would paint the canvas white behind
 * a dark form. The window's own background colour covers what `body` does not.
 *
 * It also hides the app launcher and the companion rail. The account's view hides those
 * through the app's stylesheet and its settings; this window carries no preload and no
 * stylesheet, so it hides them itself.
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
  partition: string;
  accountIndex: number;
  /** The account's address, for the window title. */
  email?: string;
}

/**
 * Names the window after what is being edited, in the shape Gmail's compose window uses:
 * the name, the account, the product.
 *
 * The name is read from the editor's own title field and re-read on every keystroke, so
 * the window follows the event as it is renamed rather than freezing on what it was
 * called when it opened. The timer is there because Google rewrites the page title itself
 * as the editor settles, and the last writer wins.
 */
function titleScript(fallback: string, email: string | undefined): string {
  const suffix = email ? ` - ${email} - Google Calendar` : ' - Google Calendar';
  return `
    (() => {
      const SUFFIX = ${JSON.stringify(suffix)};
      const FALLBACK = ${JSON.stringify(fallback)};
      const apply = () => {
        const name = (document.querySelector('#xTiIn')?.value ?? '').trim() || FALLBACK;
        const next = name + SUFFIX;
        if (document.title !== next) document.title = next;
      };
      apply();
      document.addEventListener('input', apply, true);
      setInterval(apply, 1000);
    })();
  `;
}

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
 * With no eid it opens the new-event editor.
 *
 * A save here does not refresh the account's own view; the poll picks the change up on
 * its next pass, which is the same path a change made on another device takes.
 */
export function openEventEditWindow(options: EventEditWindowOptions): BrowserWindow {
  const { eid, partition, accountIndex, email } = options;
  const base = `${CALENDAR_BASE_URL}/calendar/u/${accountIndex}/r/eventedit`;
  const url = eid ? `${base}/${encodeURIComponent(eid)}` : base;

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
    },
  });

  /**
   * Closes the window when the editor goes away.
   *
   * Cancel, Save and the editor's ✕ all end the editor without closing the window, which
   * would leave a Calendar page behind in a window opened for one event. The title field is
   * the one node always present while the editor is open, so its removal is the signal. It
   * is watched rather than the route, because the editor also closes without navigating.
   *
   * The first tick waits for the field, so the window is not closed while the editor is
   * still loading.
   */
  const CLOSE_WITH_EDITOR_SCRIPT = `(() => {
  const watch = () => {
    if (!document.querySelector('#xTiIn')) return setTimeout(watch, 300);
    const observer = new MutationObserver(() => {
      if (document.querySelector('#xTiIn')) return;
      observer.disconnect();
      window.close();
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
  };
  watch();
})();`;

  window.webContents.on('did-finish-load', () => {
    // The same editor text the account's view injects, plus this window's own chrome.
    void window.webContents.insertCSS(`${POPOUT_CHROME_CSS}\n${getEditorCss()}`, {
      cssOrigin: 'user',
    });
    const fallback = eid ? 'Event' : 'Create event';
    void window.webContents.executeJavaScript(titleScript(fallback, email)).catch(() => {});
    void window.webContents.executeJavaScript(CLOSE_WITH_EDITOR_SCRIPT).catch(() => {});
  });

  // The editor's own links are not this window's job: a page that leaves Calendar would
  // replace the editor with something it cannot show.
  window.webContents.on('will-navigate', (event, target) => {
    if (target.startsWith(CALENDAR_BASE_URL)) return;
    event.preventDefault();
    log.info('Edit window blocked a navigation away from Calendar');
  });

  void window.loadURL(url).catch((err) => log.warn('Edit window failed to load:', err));
  log.info('Opened an event editor window');
  return window;
}
