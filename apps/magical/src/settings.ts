import { app } from 'electron';
import { getAllChromiumProfiles, getDefaultBrowser, SUPPORTED_BROWSERS } from '@magic-apps/core';
import { createLogger } from '@magic-apps/core/logger';
import { sendToHelper } from './swift-helper.js';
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
 * The settings window lives in the Swift helper, so opening it is a message
 * rather than a call. State is pushed with the request instead of the helper
 * asking for it: the helper may have been respawned and be blank, and a window
 * that opens showing stale toggles is worse than one that takes a moment.
 */
export function openSettingsWindow(
  accounts: AccountsManager,
  pane?: string,
  events?: Map<string, NormalizedCalendarEvent[]>,
  needsSignIn?: ReadonlySet<string>,
): void {
  log.info(`Opening settings window, pane=${pane ?? 'default'}`);
  const { calendars } = buildSerializedCalendars(accounts.getAccounts(), events);
  sendToHelper('settings.show', {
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
}

/** Pushes the account list and their calendars to an already-open settings window. */
export function pushAccountsToSettings(
  accounts: AccountsManager,
  events?: Map<string, NormalizedCalendarEvent[]>,
  needsSignIn?: ReadonlySet<string>,
): void {
  log.info(`Pushing ${accounts.getAccounts().length} account(s) to settings`);
  const { calendars } = buildSerializedCalendars(accounts.getAccounts(), events);
  sendToHelper('accounts.update', {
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
  sendToHelper('calendars.update', { calendars });
}

/** Pushes settings to an already-open window, after a change made elsewhere —
 *  the View menu's Appearance items write the same value the General tab does. */
export function pushSettingsToHelper(): void {
  log.info('Pushing settings updates to helper');
  sendToHelper('settings.update', {
    settings: loadSettings(),
    focusFilter: focusFilterSummary(),
  });
}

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
  }));
}

/** Pushes the claim state to an open Settings window, after a claim changed it. */
export function pushDefaultReaderState(): void {
  sendToHelper('settings.update', {
    settings: { handlesDefaultReader: holdsDefaultReader() },
  });
}
