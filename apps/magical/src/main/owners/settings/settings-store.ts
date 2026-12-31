import { app } from 'electron';
import { createLogger } from '@magic-apps/core/logger';
import {
  getDefaultBrowser,
  parseAccountId,
  readSecretFile,
  writeSecretFile,
} from '@magic-apps/core';
import fs from 'node:fs';
import type { CalendarRef, MagicalSettings } from '../../../lib/settings-types.js';

export type { CalendarRef, MagicalSettings } from '../../../lib/settings-types.js';
import path from 'node:path';

const log = createLogger('Settings');

const SETTINGS_FILENAME = 'settings.json';

const DEFAULT_SETTINGS: MagicalSettings = {
  theme: 'system',
  launchAtLogin: false,
  openLinksIn: 'system',
  transparentBackground: true,
  hideSidebar: false,
  hideTasksTab: false,
  addEventAccountPicker: 'active',
  inactiveAccountSuspendMinutes: 5,
  meetingAlertsEnabled: true,
  meetingAlertLeadMinutes: 5,
  alwaysJoinInBrowser: false,
  openTodoistLinksInApp: true,
  sidebarVisible: true,
  lastTimeframe: 'day',
  isCalendarCollapsed: false,
  showMenuBarIcon: true,
  menuBarDisplayMode: 'iconOnly',
  showMenuBarAccountColor: true,
  hiddenCalendars: [],
  hiddenCalendarsRevision: 0,
  disabledAlertCalendarIds: [],
  dockBadgeMode: 'allPending',
  askAboutDefaultCalendarApp: true,
  showCompletedTasks: true,
  showDeclinedEvents: true,
  lastActiveAccountId: '',
  firstWeekdayByAccount: {},
};

let cached: MagicalSettings | null = null;

/**
 * Set when settings.json is there and did not yield a value.
 *
 * The session then runs on defaults and writes nothing. A file that is only
 * unreadable still holds every preference the user has set; a keychain this build
 * cannot reach is the likeliest reason, and overwriting it loses them for good.
 */
let unreadable = false;

function settingsPath(): string {
  const userData =
    typeof app?.getPath === 'function' ? app.getPath('userData') : '/tmp/magical-settings';
  return path.join(userData, SETTINGS_FILENAME);
}

/** Unknown keys in the file are dropped, so a setting retired in a later build
 *  does not linger and quietly reappear. */
/**
 * The per-account first weekdays in a stored file, dropping anything that is not a day.
 *
 * A weekday outside 1–7 would be handed to `Calendar.firstWeekday` and lay out a grid with
 * no sensible answer, so it is not a value this setting is allowed to hold.
 */
function storedFirstWeekdays(value: unknown): Record<string, number> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  const weekdays: Record<string, number> = {};
  let invalidAccountIds = 0;
  for (const [rawId, weekday] of Object.entries(value as Record<string, unknown>)) {
    const accountId = parseAccountId(rawId);
    if (!accountId) {
      invalidAccountIds += 1;
      continue;
    }
    if (typeof weekday === 'number' && Number.isInteger(weekday) && weekday >= 1 && weekday <= 7) {
      weekdays[accountId] = weekday;
    }
  }
  if (invalidAccountIds > 0) {
    log.warn(`Dropped ${invalidAccountIds} stored weekday entry/entries with no valid account id`);
  }
  return weekdays;
}

/** Whether one entry of a stored list is a shape a setting is allowed to hold. */
function isStoredListItem(item: unknown): boolean {
  if (typeof item === 'string') return true;
  if (typeof item !== 'object' || item === null) return false;
  const entry = item as Partial<CalendarRef>;
  return parseAccountId(entry.accountId) !== undefined && typeof entry.calendarId === 'string';
}

/** A stored calendar list, keeping only entries naming a real account id. */
function storedCalendarRefs(value: unknown): CalendarRef[] {
  if (!Array.isArray(value)) return [];
  const refs: CalendarRef[] = [];
  let invalid = 0;
  for (const item of value) {
    if (typeof item !== 'object' || item === null) {
      invalid += 1;
      continue;
    }
    const entry = item as Record<string, unknown>;
    const accountId = parseAccountId(entry.accountId);
    if (!accountId || typeof entry.calendarId !== 'string') {
      invalid += 1;
      continue;
    }
    refs.push({ accountId, calendarId: entry.calendarId });
  }
  if (invalid > 0) {
    log.warn(`Dropped ${invalid} stored calendar row(s) with no valid account or calendar id`);
  }
  return refs;
}

export function mergeSettings(stored: unknown): MagicalSettings {
  const merged = { ...DEFAULT_SETTINGS };
  if (!stored || typeof stored !== 'object') return merged;

  for (const key of Object.keys(DEFAULT_SETTINGS) as (keyof MagicalSettings)[]) {
    const value = (stored as Record<string, unknown>)[key];
    if (value === undefined) continue;

    // `typeof` alone is not enough once a setting holds an array: `null` and `{}` are both
    // `'object'`, so a corrupt file would put either where a list belongs and every reader
    // would then have to defend itself.
    const fallback = DEFAULT_SETTINGS[key];
    if (key === 'firstWeekdayByAccount') {
      // A record, and `typeof null` is `'object'`, so the generic check below would let a
      // null through and every reader would then have to defend itself. Bad entries are
      // dropped one at a time rather than losing the whole map.
      (merged as Record<string, unknown>)[key] = storedFirstWeekdays(value);
      continue;
    }
    if (key === 'hiddenCalendars') {
      (merged as Record<string, unknown>)[key] = storedCalendarRefs(value);
      continue;
    }
    if (Array.isArray(fallback)) {
      // Two shapes of list are stored: ids, and calendars named by account. Checking only
      // for strings silently emptied the second on every read, so the popover's filter
      // could be saved and never came back.
      if (Array.isArray(value) && value.every(isStoredListItem)) {
        (merged as Record<string, unknown>)[key] = value;
      }
      continue;
    }

    if (typeof value === typeof fallback) {
      (merged as Record<string, unknown>)[key] = value;
    }
  }
  return merged;
}

/**
 * The browser links open in before the user has chosen one.
 *
 * An install that never touched the setting adopts the Mac's default when we can launch
 * that browser with a profile, so an account's profile works without a second step.
 * Anything else stays `system`, which leaves the URL to macOS and keeps a domain owned by a
 * desktop app opening there.
 */
function defaultLinkBrowser(): string {
  const browser = getDefaultBrowser();
  return browser.isChromium ? browser.id : 'system';
}

export function loadSettings(): MagicalSettings {
  if (cached) return { ...cached };
  try {
    const stored = readSecretFile<unknown>(settingsPath());
    if (stored !== null) {
      const merged = mergeSettings(stored);
      // A settings file written before this setting existed has no `openLinksIn`, and `mergeSettings`
      // would give it the default `system`, which is indistinguishable from someone who chose to let
      // macOS decide. A fresh install should follow the Mac's browser, so that is filled in here.
      // Anything we cannot launch with a profile stays `system`.
      const storedChoice = (stored as Record<string, unknown>)?.openLinksIn;
      if (typeof storedChoice !== 'string') {
        merged.openLinksIn = defaultLinkBrowser();
      }
      cached = merged;
      return { ...cached };
    }
  } catch (err) {
    // Every preference is then back to factory, which the user cannot tell
    // apart from a fresh install.
    unreadable = true;
    log.error(
      'settings.json could not be read; every setting is back to its default and nothing will be saved this session:',
      err,
    );
  }
  cached = { ...DEFAULT_SETTINGS, openLinksIn: defaultLinkBrowser() };
  return { ...cached };
}

export function saveSetting<K extends keyof MagicalSettings>(
  key: K,
  value: MagicalSettings[K],
): MagicalSettings {
  const settings = loadSettings();
  settings[key] = value;
  cached = settings;

  if (unreadable) {
    log.error(
      `Not writing ${String(key)}: settings.json could not be read, and everything it still holds would be lost.`,
    );
    return { ...settings };
  }

  try {
    const file = settingsPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeSecretFile(file, settings);
  } catch (err) {
    // The write is allowed to fail — a restricted environment is not worth crashing over,
    // and the value is still live in memory for this session. Staying silent about it is
    // not: a setting that is kept until you quit and gone when you come back looks like a
    // setting nobody implemented, and nothing else in the app would ever say otherwise.
    log.error(
      `Could not write ${String(key)} to settings.json; it will not survive a restart:`,
      err,
    );
  }
  return { ...settings };
}
