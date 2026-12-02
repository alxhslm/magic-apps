import { BrowserWindow, nativeTheme } from 'electron';
import { getGoogleSurfaceColor } from '@magic-apps/core';
import { createLogger } from '@magic-apps/core/logger';
import { CALENDAR_BASE_URL } from './constants.js';

const log = createLogger('EventEditWindow');

export interface EventEditWindowOptions {
  /** The event to edit, or nothing for a new one. */
  eid?: string;
  partition: string;
  accountIndex: number;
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
 * With no eid it is the new-event editor, which is what Command-clicking Create opens: the
 * menu that control normally raises exists to choose between an event and a task, and the
 * gesture names the window rather than the kind.
 *
 * A save here does not refresh the account's own view; the poll picks the change up on
 * its next pass, which is the same path a change made on another device takes.
 */
export function openEventEditWindow(options: EventEditWindowOptions): BrowserWindow {
  const { eid, partition, accountIndex } = options;
  const base = `${CALENDAR_BASE_URL}/calendar/u/${accountIndex}/r/eventedit`;
  const url = eid ? `${base}/${encodeURIComponent(eid)}` : base;

  const window = new BrowserWindow({
    width: 720,
    height: 820,
    minWidth: 520,
    minHeight: 480,
    backgroundColor: getGoogleSurfaceColor(nativeTheme.shouldUseDarkColors),
    webPreferences: {
      partition,
      contextIsolation: true,
      nodeIntegration: false,
    },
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
