import { app, dialog } from 'electron';
import * as os from 'node:os';
import {
  canRemoveAllAppData as canRemoveAllAppDataFor,
  isDemoMode,
  removeAllAppDataAndQuit as removeAllAppDataAndQuitFor,
  scheduleRemoval,
  setOpenAtLogin,
  type RemoveAllDataContext,
} from '@magic-apps/core';
import { clearAllNotifications } from '@magic-apps/core/notifications';
import { appGroupContainerPath } from '../native/native-widgets.js';
import { uiString } from '../../lib/strings.js';

/**
 * "Remove All App Data and Quit…" -- the app menu item that leaves nothing of the
 * install behind. The flow and its gate live in `@magic-apps/core`; this supplies
 * Magimail's identity and platform bindings.
 */

const APP_NAME = 'Magimail';
const BUNDLE_ID = 'com.alexhaslam.magimail';

/** Set to `1` to offer the item on a run the gate below would otherwise refuse. */
export const REMOVE_ALL_ENV_VAR = 'MAGIMAIL_REMOVE_ALL';

const context: RemoveAllDataContext = {
  appName: APP_NAME,
  bundleId: BUNDLE_ID,
  envVar: REMOVE_ALL_ENV_VAR,
  app,
  showMessageBox: (options) => dialog.showMessageBox(options),
  uiString,
  isDemoMode,
  appGroupContainerPath,
  setOpenAtLogin,
  clearAllNotifications,
  scheduleRemoval,
  homeDir: os.homedir,
};

/** Whether this launch may offer "Remove All App Data and Quit…". */
export function canRemoveAllAppData(env: NodeJS.ProcessEnv = process.env): boolean {
  return canRemoveAllAppDataFor(context, env);
}

/** Confirms, then removes everything the install wrote and quits. */
export async function removeAllAppDataAndQuit(): Promise<void> {
  return removeAllAppDataAndQuitFor(context);
}
