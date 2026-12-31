import { app, dialog, type BaseWindow } from 'electron';
import { createLogger } from '@magic-apps/core/logger';
import type { MagicalSettings } from './owners/settings/settings-store.js';
import { uiString } from '../lib/strings.js';

const log = createLogger('DefaultClient');

/** The setting the launch prompt reads and writes. */
export interface DefaultClientSettingsStore {
  loadSettings: () => Pick<MagicalSettings, 'askAboutDefaultCalendarApp'>;
  saveSetting: (key: 'askAboutDefaultCalendarApp', value: boolean) => void;
}

/**
 * default-client.ts
 *
 * Asks once whether Magical should open calendar feed links.
 *
 * `webcal:` and `ical:` are URL schemes, so `app.setAsDefaultProtocolClient` claims them.
 * A `.ics` file is a content type, which Electron can only declare, through
 * `fileAssociations`; macOS then lists Magical under Open With and the user picks it in
 * Finder's Get Info. Nothing here reads or writes that choice, because Electron has no API
 * to read it with.
 */

const FEED_SCHEMES = ['webcal', 'ical'] as const;

/** Whether Magical opens both feed schemes today. */
export function holdsDefaultReader(): boolean {
  return FEED_SCHEMES.every((scheme) => {
    try {
      return app.isDefaultProtocolClient(scheme);
    } catch (err) {
      log.warn(`Could not read whether Magical opens ${scheme}:`, err);
      return false;
    }
  });
}

/** Claims both feed schemes. Returns whether macOS took every one. */
export function claimDefaultReader(): boolean {
  const claimed = FEED_SCHEMES.map((scheme) => {
    try {
      if (app.isDefaultProtocolClient(scheme)) return true;
      return app.setAsDefaultProtocolClient(scheme);
    } catch (err) {
      log.warn(`Could not claim ${scheme}:`, err);
      return false;
    }
  });
  const took = claimed.every(Boolean);
  log.info(`Claiming webcal: and ical: ${took ? 'ok' : 'refused'}`);
  return took;
}

/**
 * Claims the schemes and reports what happened, for the menu item.
 *
 * Always answers, unlike the launch prompt: the user chose this deliberately, so silence
 * would read as a broken menu item. That includes the case where Magical already holds
 * both schemes, which is the answer they were looking for. Mirrors Magimail's
 * `promptSetAsDefault`.
 */
export async function promptSetAsDefault(parentWindow: BaseWindow | null): Promise<void> {
  const parent = parentWindow && !parentWindow.isDestroyed() ? parentWindow : null;
  const say = (type: 'info' | 'warning', message: string, detail: string) =>
    parent
      ? dialog.showMessageBox(parent, {
          type,
          message,
          detail,
          title: uiString('dialog.defaultCalendar.title'),
        })
      : dialog.showMessageBox({
          type,
          message,
          detail,
          title: uiString('dialog.defaultCalendar.title'),
        });

  if (holdsDefaultReader()) {
    await say(
      'info',
      uiString('dialog.defaultCalendar.alreadyDefault.message'),
      uiString('dialog.defaultCalendar.alreadyDefault.detail'),
    );
    return;
  }

  const claimed = claimDefaultReader();
  await say(
    claimed ? 'info' : 'warning',
    claimed
      ? uiString('dialog.defaultCalendar.claimed.message')
      : uiString('dialog.defaultCalendar.refused.message'),
    claimed
      ? uiString('dialog.defaultCalendar.claimed.detail')
      : uiString('dialog.defaultCalendar.refused.detail'),
  );
}

/**
 * Offers to make Magical the handler for feed links, once.
 *
 * Asked at launch rather than the first time a link is clicked: by then the user has had
 * to work around it, which is the friction this removes.
 *
 * Three answers rather than two. "Not Now" leaves the question open for next launch;
 * "Don't Ask Again" closes it for good, and is the reason this cannot be a plain confirm.
 */
export async function offerToBecomeDefault(
  parentWindow: BaseWindow | null,
  settingsStore: DefaultClientSettingsStore,
): Promise<void> {
  if (!settingsStore.loadSettings().askAboutDefaultCalendarApp) return;
  if (holdsDefaultReader()) return;

  const parent = parentWindow && !parentWindow.isDestroyed() ? parentWindow : null;
  const options = {
    type: 'question' as const,
    buttons: [
      uiString('dialog.defaultCalendar.useMagical'),
      uiString('dialog.defaultCalendar.notNow'),
      uiString('dialog.defaultCalendar.dontAskAgain'),
    ],
    defaultId: 0,
    cancelId: 1,
    title: uiString('dialog.defaultCalendar.title'),
    message: uiString('dialog.defaultCalendar.question'),
    detail: uiString('dialog.defaultCalendar.detail'),
  };

  const { response } = parent
    ? await dialog.showMessageBox(parent, options)
    : await dialog.showMessageBox(options);

  if (response === 0) claimDefaultReader();
  else if (response === 2) settingsStore.saveSetting('askAboutDefaultCalendarApp', false);
}
