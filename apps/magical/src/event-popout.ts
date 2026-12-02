import { BrowserWindow, nativeTheme } from 'electron';
import { getGoogleSurfaceColor } from '@magic-apps/core';
import { createLogger } from '@magic-apps/core/logger';
import { CALENDAR_BASE_URL } from './constants.js';

const log = createLogger('EventPopout');

/**
 * A window the size of one event card, not of a calendar.
 *
 * The card is Calendar's own detail panel, and it is a popover positioned against the
 * grid, so the grid stays in the document and is hidden with `visibility` rather than
 * removed: taking it out of flow moves the panel with it. Nothing here sets a colour, so
 * the card keeps whatever Google paints for the theme it is in.
 *
 * `inset: 0` with `width: auto` fills the window without pushing the panel's own toolbar
 * off the edge, which `100vw` does. The children are capped because the panel's content is
 * about 500px wide and overflows a narrower window, which clips its close control.
 */
const CARD_CSS = `
  html, body { overflow: hidden !important; }
  body * { visibility: hidden !important; }
  div[role="dialog"], div[role="dialog"] * { visibility: visible !important; }
  div[role="dialog"] {
    position: fixed !important;
    inset: 0 !important;
    width: auto !important;
    height: auto !important;
    max-width: none !important;
    max-height: none !important;
    margin: 0 !important;
    border-radius: 0 !important;
    box-shadow: none !important;
  }
  div[role="dialog"] > * { max-width: 100% !important; box-sizing: border-box !important; }
`;

/**
 * Waits for the card to be drawn, and reports what it calls itself.
 *
 * The window is created hidden, so this is what stands between the user and the full
 * calendar flashing past: until the panel exists there is a grid on screen, and showing
 * the window before then shows the wrong thing. The name comes from the dialog's own
 * accessible label, which is the event's summary, so the title needs no second lookup.
 *
 * The wait is bounded: a card that never arrives shows the window anyway, because a
 * window that never appears is worse than one that appears empty.
 */
const PANEL_READY_SCRIPT = `
  (async () => {
    const started = Date.now();
    while (Date.now() - started < 8000) {
      const dialog = document.querySelector('div[role="dialog"]');
      if (dialog) {
        const id = dialog.getAttribute('aria-labelledby');
        const label = id ? (document.getElementById(id)?.textContent ?? '') : '';
        return (label || dialog.getAttribute('aria-label') || '').trim();
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return '';
  })();
`;

/**
 * Closes the window when the card it was opened for is dismissed.
 *
 * The panel's own close control shuts the panel, not the window, and behind the panel
 * there is nothing but the hidden grid: without this, pressing it leaves a blank window
 * the user has to close twice. Waits for a panel to appear first, because the window
 * spends its first second loading with no panel in the document at all.
 */
const CLOSE_WITH_PANEL_SCRIPT = `
  (() => {
    let seen = false;
    setInterval(() => {
      const open = !!document.querySelector('div[role="dialog"]');
      if (open) seen = true;
      else if (seen) window.close();
    }, 400);
  })();
`;

export interface EventPopoutOptions {
  eid: string;
  partition: string;
  accountIndex: number;
}

/**
 * Shows one event's detail card in a window of its own.
 *
 * The window loads the eid URL, which is the only URL that opens a panel without going
 * through the editor, and then hides everything around the panel. It carries the
 * account's session partition and no preload: the partition is what signs it in, and no
 * preload is what stops the app's own injected controls, the pop-out button among them,
 * appearing inside a pop-out.
 *
 * It is not wired into a reveal yet. It is the answer for a reveal that arrives while the
 * account's view is mid-edit, where loading the eid URL in that view is bounced straight
 * back to the editor by Calendar's own draft state, and a second document is not.
 */
export function openEventPopout(options: EventPopoutOptions): BrowserWindow {
  const { eid, partition, accountIndex } = options;
  const url = `${CALENDAR_BASE_URL}/calendar/u/${accountIndex}/r?eid=${encodeURIComponent(eid)}`;

  const window = new BrowserWindow({
    width: 460,
    height: 680,
    minWidth: 360,
    minHeight: 420,
    show: false,
    // Behind the card, for the moment before it paints. Google's own surface colour, so
    // the frame does not flash white in dark mode or dark in light mode.
    backgroundColor: getGoogleSurfaceColor(nativeTheme.shouldUseDarkColors),
    title: 'Event',
    webPreferences: {
      partition,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // The page names itself after the calendar; the window is named after the event.
  window.on('page-title-updated', (event) => event.preventDefault());

  window.webContents.on('did-finish-load', () => {
    void window.webContents.insertCSS(CARD_CSS);
    void window.webContents.executeJavaScript(CLOSE_WITH_PANEL_SCRIPT).catch(() => {});

    void window.webContents
      .executeJavaScript(PANEL_READY_SCRIPT)
      .then((title: unknown) => {
        if (window.isDestroyed()) return;
        const name = typeof title === 'string' ? title.trim() : '';
        if (name) window.setTitle(name);
        window.show();
      })
      .catch(() => {
        if (!window.isDestroyed()) window.show();
      });
  });

  // The card's own links are the point of it; a page that leaves Calendar is not
  // something this window can show, and it would replace the card to show it.
  window.webContents.on('will-navigate', (event, target) => {
    if (target.startsWith(CALENDAR_BASE_URL)) return;
    event.preventDefault();
    log.info('Pop-out blocked a navigation away from Calendar');
  });

  void window.loadURL(url).catch((err) => log.warn('Pop-out failed to load:', err));
  log.info('Opened an event pop-out');
  return window;
}
