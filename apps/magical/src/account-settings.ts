import type { AccountId } from '@magic-apps/core';
import { canonicaliseCalendarId } from './calendars.js';
import { loadSettings, saveSetting } from './settings-store.js';

/**
 * Drops everything account-keyed from the settings file that names an account that has gone.
 *
 * A calendar mute or a hidden calendar names its account: an entry left behind is dead
 * weight, and a first-day setting would come back into play if an id were ever reused.
 * These are the user's own choices, not caches, so only entries naming a gone account are
 * dropped.
 */
export function forgetAccountSettings(live: ReadonlySet<AccountId | string>): void {
  const hidden = loadSettings().hiddenCalendars ?? [];
  const keptHidden = hidden
    .filter((ref) => live.has(ref.accountId))
    .map((ref) => ({
      accountId: ref.accountId,
      calendarId: canonicaliseCalendarId(ref.calendarId),
    }));
  if (
    keptHidden.length !== hidden.length ||
    JSON.stringify(keptHidden) !== JSON.stringify(hidden)
  ) {
    saveSetting('hiddenCalendars', keptHidden);
  }

  // A mute names `accountId|calendarId`; a bare calendar id is the older, account-wide
  // shape and is left alone because no account can be read out of it.
  const muted = loadSettings().disabledAlertCalendarIds ?? [];
  const keptMuted = muted.filter((entry) => {
    const sep = entry.indexOf('|');
    return sep < 0 ? true : live.has(entry.slice(0, sep));
  });
  if (keptMuted.length !== muted.length) saveSetting('disabledAlertCalendarIds', keptMuted);

  // Google's Start of the week is per Google account, so the remembered weekdays are keyed
  // by one. A removed account's entry would come back into play if its id were ever reused.
  const weekdays = loadSettings().firstWeekdayByAccount ?? {};
  const keptWeekdays = Object.fromEntries(
    Object.entries(weekdays).filter(([accountId]) => live.has(accountId)),
  );
  if (Object.keys(keptWeekdays).length !== Object.keys(weekdays).length) {
    saveSetting('firstWeekdayByAccount', keptWeekdays);
  }
}

/** Clears the remembered active account when it names the account that has just gone. */
export function clearRememberedActiveAccount(accountId: AccountId): void {
  if (loadSettings().lastActiveAccountId === accountId) {
    saveSetting('lastActiveAccountId', '');
  }
}
