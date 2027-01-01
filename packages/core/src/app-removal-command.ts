import * as path from 'node:path';

import type { MessageBoxOptions, MessageBoxReturnValue } from 'electron';

import type { AppRemovalInput } from './app-removal.js';
import { createLogger } from './logger.js';

const log = createLogger('Removal');

/** The `dialog.showMessageBox` buttons, by index. Cancel is both default and cancel. */
const CANCEL_BUTTON = 0;
const REMOVE_BUTTON = 1;

/** Keys the core flow asks each app's catalogue for. */
export const REMOVE_ALL_DATA_KEYS = {
  title: 'dialog.removeAllData.title',
  message: 'dialog.removeAllData.message',
  detail: 'dialog.removeAllData.detail',
  confirm: 'dialog.removeAllData.confirm',
} as const;

export interface RemoveAllDataContext {
  appName: string;
  bundleId: string;
  /** The environment variable that bypasses the launch gate, e.g. `MAGIMAIL_REMOVE_ALL`. */
  envVar: string;
  app: {
    isPackaged: boolean;
    name: string;
    getPath(name: 'appData' | 'userData' | 'logs'): string;
    quit(): void;
  };
  showMessageBox: (options: MessageBoxOptions) => Promise<Pick<MessageBoxReturnValue, 'response'>>;
  uiString: (key: string, params?: Record<string, string | number>) => string;
  isDemoMode: () => boolean;
  appGroupContainerPath: () => string | null;
  setOpenAtLogin: (open: boolean) => void;
  clearAllNotifications: () => void;
  scheduleRemoval: (input: AppRemovalInput) => void;
  homeDir: () => string;
}

/**
 * Whether this launch may offer "Remove All App Data and Quit…".
 *
 * Only a normal installed launch, because the item removes *the install's* files. A
 * `--profile`, `--user-data-dir`, `<APP>_USER_DATA_DIR` or demo run keeps its own
 * userData, and a menu that quietly deleted the default install's accounts from such a run
 * would be deleting somebody else's data. A demo is refused even though its profile
 * differs from the default, since the App Group container it is kept out of is keyed to
 * the bundle rather than to the profile.
 */
export function canRemoveAllAppData(
  context: Pick<RemoveAllDataContext, 'envVar' | 'app' | 'isDemoMode'>,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env[context.envVar] === '1') return true;
  if (!context.app.isPackaged) return false;
  if (context.isDemoMode()) return false;

  const defaultUserData = path.join(context.app.getPath('appData'), context.app.name);
  return path.resolve(context.app.getPath('userData')) === path.resolve(defaultUserData);
}

/**
 * Confirms, then removes everything the install wrote and quits.
 *
 * The login item and the notifications are cleared from here rather than left to the
 * shell: neither is a file under userData, and a login item that outlives the bundle would
 * keep launching something that is no longer there.
 */
export async function removeAllAppDataAndQuit(context: RemoveAllDataContext): Promise<void> {
  const { response } = await context.showMessageBox({
    type: 'warning',
    title: context.uiString(REMOVE_ALL_DATA_KEYS.title),
    message: context.uiString(REMOVE_ALL_DATA_KEYS.message),
    detail: context.uiString(REMOVE_ALL_DATA_KEYS.detail, { app: context.appName }),
    buttons: [context.uiString('dialog.cancel'), context.uiString(REMOVE_ALL_DATA_KEYS.confirm)],
    defaultId: CANCEL_BUTTON,
    cancelId: CANCEL_BUTTON,
    noLink: true,
  });
  if (response !== REMOVE_BUTTON) return;

  log.warn('Removing all app data and quitting');

  // Every step before the quit is guarded on its own: the user has confirmed the
  // removal, and one of them throwing must not leave the app open having done nothing.
  try {
    context.setOpenAtLogin(false);
  } catch (err) {
    // A login item that outlives the bundle keeps launching something that is gone,
    // but it is recoverable from System Settings.
    log.error('Could not clear the login item before removal:', err);
  }

  try {
    context.clearAllNotifications();
  } catch (err) {
    log.error('Could not clear notifications before removal:', err);
  }

  try {
    context.scheduleRemoval({
      appName: context.appName,
      bundleId: context.bundleId,
      home: context.homeDir(),
      userDataPath: context.app.getPath('userData'),
      logsPath: context.app.getPath('logs'),
      // A demo run must never reach the real App Group container. Every other caller of
      // `appGroupContainerPath` gates on the same flag; this one does too.
      groupContainerPath: context.isDemoMode() ? null : context.appGroupContainerPath(),
    });
  } catch (err) {
    log.error('Could not schedule the removal:', err);
  }

  context.app.quit();
}
