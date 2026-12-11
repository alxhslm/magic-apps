import { app } from 'electron';
import { getAllChromiumProfiles, getDefaultBrowser, SUPPORTED_BROWSERS } from '@magic-apps/core';
import { createLogger } from '@magic-apps/core/logger';
import { pushSettings, showSettings } from './native-addon.js';
import { loadSettings } from './settings-store.js';
import { holdsDefaultReader } from './default-client.js';

/** Every browser we can launch ourselves, which is not the same as one we have profiles for. */
const CHOOSABLE_BROWSERS = SUPPORTED_BROWSERS.filter((b) => b.id !== 'system').map((b) => ({
  id: b.id,
  name: b.name,
  bundleId: b.bundleId ?? '',
  isChromium: b.isChromium === true,
}));
import { buildSerializedCalendars } from './calendars.js';
import { getActiveFocusFilter } from './focus-filter-manager.js';
import type { AccountsManager } from './accounts-manager.js';
import type { NormalizedCalendarEvent } from './calendar-decoder.js';

const log = createLogger('Settings');

/**
 * State travels with the request rather than being asked for: the window holds the last
 * push and nothing else, so a window that opens showing stale toggles would be worse than
 * one that takes a moment.
 */
export function openSettingsWindow(
  accounts: AccountsManager,
  pane?: string,
  events?: Map<string, NormalizedCalendarEvent[]>,
  needsSignIn?: ReadonlySet<string>,
): void {
  const { calendars } = buildSerializedCalendars(accounts.getAccounts(), events);
  const shown = showSettings({
    pane,
    // `handlesDefaultReader` is not a stored setting: it is Electron's answer to a question the
    // Settings window cannot ask itself, carried in the same push.
    settings: { ...loadSettings(), handlesDefaultReader: holdsDefaultReader() },
    focusFilter: focusFilterSummary(),
    accounts: accountPayload(accounts, needsSignIn),
    browserProfiles: getAllChromiumProfiles(),
    defaultBrowser: getDefaultBrowser(),
    browsers: CHOOSABLE_BROWSERS,
    calendars,
    appVersion: app.getVersion(),
  });
  if (shown) log.info(`Opened the settings window, pane=${pane ?? 'default'}`);
}

/** Pushes the account list and their calendars to an already-open settings window. */
export function pushAccountsToSettings(
  accounts: AccountsManager,
  events?: Map<string, NormalizedCalendarEvent[]>,
  needsSignIn?: ReadonlySet<string>,
): void {
  log.info(`Pushing ${accounts.getAccounts().length} account(s) to settings`);
  const { calendars } = buildSerializedCalendars(accounts.getAccounts(), events);
  pushSettings({
    accounts: accountPayload(accounts, needsSignIn),
    browserProfiles: getAllChromiumProfiles(),
    calendars,
  });
}

/** Pushes updated calendar metadata to an already-open settings window. */
export function pushCalendarsToSettings(
  accounts: AccountsManager,
  events?: Map<string, NormalizedCalendarEvent[]>,
): void {
  const { calendars } = buildSerializedCalendars(accounts.getAccounts(), events);
  pushSettings({ calendars });
}

/** Pushes settings to an already-open window, after a change made elsewhere —
 *  the View menu's Appearance items write the same value the General tab does. */
export function pushSettingsToWindow(): void {
  log.info('Pushing settings updates to the settings window');
  pushSettings({
    settings: loadSettings(),
    focusFilter: focusFilterSummary(),
  });
}

/**
 * The Focus filter as the Settings window reads it out.
 *
 * Counts rather than the filter itself: the wording is localised in the String Catalog, so
 * only the numbers cross the bridge. `accountCount` is of accounts, not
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
    accountCount: filter?.activeAccounts.length ?? 0,
    preventAccess: filter?.preventAccess ?? false,
  };
}

/**
 * `needsAuth` is what puts a Sign In button on the row.
 *
 * Settings is where an account is added, so it is where the user looks when one has
 * stopped working; a row that says nothing leaves them editing the colour of an account
 * that cannot read anything.
 */
function accountPayload(accounts: AccountsManager, needsSignIn?: ReadonlySet<string>) {
  return accounts.getAccounts().map((a) => ({
    id: a.id,
    name: a.name,
    color: a.color,
    needsAuth: needsSignIn?.has(a.id) ?? false,
    // The profile menu names the profile this account would match, and cannot without it.
    email: a.email ?? '',
    browserProfile: a.browserProfile ?? '_auto',
  }));
}

/** Pushes the claim state to an open Settings window, after a claim changed it. */
export function pushDefaultReaderState(): void {
  pushSettings({ settings: { handlesDefaultReader: holdsDefaultReader() } });
}
