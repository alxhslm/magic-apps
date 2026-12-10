import { app } from 'electron';
import { getAllChromiumProfiles, getDefaultBrowser, SUPPORTED_BROWSERS } from '@magic-apps/core';
import { createLogger } from '@magic-apps/core/logger';
import { sendToHelper } from './swift-helper.js';
import { loadSettings } from './settings-store.js';
import { isDefaultReader } from './default-client.js';
import { getActiveFocusFilter } from './focus-filter-manager.js';

/** Every browser we can launch ourselves, which is not the same as one we have profiles for. */
const CHOOSABLE_BROWSERS = SUPPORTED_BROWSERS.filter((b) => b.id !== 'system').map((b) => ({
  id: b.id,
  name: b.name,
  bundleId: b.bundleId ?? '',
  isChromium: b.isChromium === true,
}));

const log = createLogger('Settings');

/**
 * The Focus filter as the Settings window reads it out.
 *
 * Counts rather than the filter itself: the wording is localised in the helper's String
 * Catalog, so only the numbers cross the pipe. `accountCount` is of accounts, not
 * calendars, because an account is the unit the access toggle acts on.
 */
function focusFilterSummary(): {
  isActive: boolean;
  accountCount: number;
  preventAccess: boolean;
} {
  const filter = getActiveFocusFilter();
  return {
    isActive: filter !== null,
    accountCount: filter?.activeAccountIds.length ?? 0,
    preventAccess: filter?.disableExcludedAccounts ?? false,
  };
}

export function openSettingsWindow(pane?: string, accounts?: unknown[]): void {
  const settings = loadSettings();
  log.info(`Opening the settings window, pane=${pane ?? 'default'}`);
  sendToHelper('settings.show', {
    pane,
    // `handlesDefaultReader` is not a stored setting: it is Electron's answer to a question the
    // Settings window cannot ask itself, carried in the same push.
    settings: { ...settings, handlesDefaultReader: isDefaultReader() },
    focusFilter: focusFilterSummary(),
    accounts: accounts ?? [],
    browserProfiles: getAllChromiumProfiles(),
    defaultBrowser: getDefaultBrowser(),
    browsers: CHOOSABLE_BROWSERS,
    appVersion: app.getVersion(),
  });
}

/** Pushes the claim state to an open Settings window, after a claim changed it. */
export function pushDefaultReaderState(): void {
  sendToHelper('settings.update', {
    settings: { handlesDefaultReader: isDefaultReader() },
  });
}

/** Pushes the Focus state to an open Settings window, after a Focus change moved it. */
export function pushFocusFilterState(): void {
  sendToHelper('settings.update', { focusFilter: focusFilterSummary() });
}
