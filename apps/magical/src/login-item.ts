import { reconcileOpenAtLogin, setOpenAtLogin } from '@magic-apps/core';
import { createLogger } from '@magic-apps/core/logger';
import type { MagicalSettings } from './settings-store.js';

/**
 * Binds core's login-item handling to Magical's settings file. The rule — that
 * the OS wins on startup — lives in core; only the storage is local.
 */

export { isOpenAtLogin } from '@magic-apps/core';

const log = createLogger('LoginItem');

/** The slice of the settings store the login item needs, injected so tests can supply their own. */
export interface LoginItemSettingsStore {
  loadSettings: () => Pick<MagicalSettings, 'launchAtLogin'>;
  saveSetting: (key: 'launchAtLogin', value: boolean) => void;
}

export function applyLaunchAtLogin(enabled: boolean): void {
  setOpenAtLogin(enabled);
}

/** Reconciles the stored setting against macOS. Returns the reconciled value. */
export function reconcileLaunchAtLogin(settingsStore: LoginItemSettingsStore): boolean {
  const stored = settingsStore.loadSettings().launchAtLogin;
  const actual = reconcileOpenAtLogin(stored, (value) =>
    settingsStore.saveSetting('launchAtLogin', value),
  );

  // The user's report is "the toggle keeps turning itself off". macOS clears
  // the login item when the bundle moves or is restored onto a new Mac, and
  // adopting that quietly leaves nothing to tell them apart from a bug.
  if (stored !== actual) {
    log.warn(`Open at Login is ${actual} in macOS but was ${stored} in settings; adopting the OS`);
  }
  return actual;
}
