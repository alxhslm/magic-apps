import * as path from 'node:path';

import { app } from 'electron';

import {
  isDemoMode,
  parseAccountId,
  readFocusFilterFile,
  watchFocusFilterNotification,
  type AccountId,
} from '@magic-apps/core';
import { createLogger } from '@magic-apps/core/logger';

import type { CalendarAccount } from '../accounts/accounts.js';
import { resolveCanonicalCalendarId, resolvePrimaryEmail } from '../../../lib/calendars.js';
import { focusNotificationSource } from '../../native/native-addon.js';
import { appGroupContainerPath } from '../../native/native-widgets.js';

const log = createLogger('FocusFilter');

/**
 * The name `MagicalAppIntents.appex` posts after it rewrites `focus-filter.json`.
 *
 * It carries no payload: a sandboxed process cannot deliver a `userInfo` dictionary over
 * `DistributedNotificationCenter`, so the name is the whole signal and the file is the
 * state.
 */
const FOCUS_NOTIFICATION = 'com.alexhaslam.magical.focusFilterChanged';

/**
 * focus-filter-manager.ts
 *
 * The macOS Focus filter Magical is under.
 *
 * The filter is written by `MagicalAppIntents.appex` and read from `focus-filter.json` by
 * `startFocusFilterWatcher`; see `docs/magical/focus-filters.md`. It decides whether a
 * banner is posted, what the Dock badge counts and what the popover lists, and the popover
 * is SwiftUI in the addon, so the silenced calendars are resolved here and pushed to it in
 * `tray.update`.
 *
 * An allow-list: a filter names the calendars that stay active, and silences everything it
 * could have named and did not. Naming nothing is no filter at all.
 */
export interface FocusFilterState {
  /**
   * Accounts the filter keeps on. An account left off silences every calendar it has,
   * whatever `activeCalendars` says.
   */
  activeAccounts: string[];
  /**
   * Calendars the filter keeps on, each keyed `accountId|calendarId`.
   *
   * Both halves, because a Google calendar id does not identify a calendar on its own:
   * Birthdays, Tasks and each locale's holidays carry the same id in every account.
   */
  activeCalendars: string[];
  /**
   * Whether an account with nothing left on is greyed out and unselectable, rather than
   * merely quiet. The account stays listed either way.
   */
  preventAccess: boolean;
  isFilterActive?: boolean;
}

export type FocusFilterChangeCallback = (filter: FocusFilterState | null) => void;

/**
 * Where the extension may have written the filter, most specific first.
 *
 * The App Group container is where it writes now, and is null on an unsigned build and in
 * a demo, since the container is keyed to the bundle rather than to `--profile`. The
 * userData copy is the pre-group location, read so an existing filter survives the
 * upgrade, and it is also what a demo and a custom profile fall back to.
 */
function focusFilterPaths(): (string | null)[] {
  // The container is shared whatever profile is in use, so a demo that read it would pick
  // up the real install's filter. `appGroupContainerPath` does not gate that itself, which
  // is why every caller here does.
  const group = isDemoMode() ? null : appGroupContainerPath();
  return [
    group ? path.join(group, 'focus-filter.json') : null,
    path.join(app.getPath('userData'), 'focus-filter.json'),
  ];
}

/**
 * Turns the extension's file into the filter the app holds.
 *
 * The stored Focus names accounts and calendars, and an account removed since leaves both
 * pointing at nothing. A filter that named only that account would silence every account
 * that remains, so its entries go. An empty `liveAccountIds` is "not known yet" rather
 * than "all removed", and prunes nothing.
 *
 * A calendar key is `<accountId>|<calendarId>`, so it is pruned on the half before the
 * separator. A key with no separator names no account and is kept.
 */
export function focusFilterFromFile(
  json: Record<string, unknown> | null,
  liveAccountIds: readonly AccountId[],
): FocusFilterState | null {
  const rawAccountValues = Array.isArray(json?.activeAccounts) ? json.activeAccounts : [];
  const accounts: AccountId[] = [];
  let invalidAccounts = 0;
  for (const value of rawAccountValues) {
    const id = parseAccountId(value);
    if (id) accounts.push(id);
    else invalidAccounts += 1;
  }

  const rawCalendarValues = Array.isArray(json?.activeCalendars) ? json.activeCalendars : [];
  const calendars: string[] = [];
  let invalidCalendars = 0;
  for (const value of rawCalendarValues) {
    if (typeof value !== 'string') {
      invalidCalendars += 1;
      continue;
    }
    const separator = value.indexOf('|');
    if (separator >= 0 && !parseAccountId(value.slice(0, separator))) {
      invalidCalendars += 1;
      continue;
    }
    calendars.push(value);
  }
  if (invalidAccounts > 0 || invalidCalendars > 0) {
    log.warn(
      `Dropped ${invalidAccounts} filter account entry/entries and ${invalidCalendars} calendar entry/entries with no valid account id`,
    );
  }

  const live = new Set<AccountId>(liveAccountIds);
  const keptAccounts = live.size > 0 ? accounts.filter((id) => live.has(id)) : accounts;
  const keptCalendars =
    live.size > 0
      ? calendars.filter((entry) => {
          const separator = entry.indexOf('|');
          if (separator < 0) return true;
          const id = parseAccountId(entry.slice(0, separator));
          return id !== undefined && live.has(id);
        })
      : calendars;

  const dropped = accounts.length - keptAccounts.length + (calendars.length - keptCalendars.length);
  if (dropped > 0) log.info(`Dropped ${dropped} filter entries naming removed accounts`);

  return keptAccounts.length + keptCalendars.length > 0
    ? {
        activeAccounts: keptAccounts,
        activeCalendars: keptCalendars,
        preventAccess: json?.preventAccess === true,
      }
    : null;
}

/** Whether two filters would silence the same calendars, in the same way. */
function sameFilter(a: FocusFilterState | null, b: FocusFilterState | null): boolean {
  if (!a || !b) return a === b;
  const sameList = (left: string[], right: string[]): boolean =>
    left.length === right.length && left.every((entry, index) => entry === right[index]);
  return (
    a.preventAccess === b.preventAccess &&
    sameList(a.activeAccounts, b.activeAccounts) &&
    sameList(a.activeCalendars, b.activeCalendars)
  );
}

/**
 * Reads the filter the extension last wrote, prunes it, and applies it.
 *
 * A filter matching the one already held is not applied again, so a re-read from an account
 * change cannot notify listeners that will ask for another re-read.
 */
export function reloadFocusFilter(liveAccountIds: readonly AccountId[]): void {
  const next = focusFilterFromFile(readFocusFilterFile(focusFilterPaths()), liveAccountIds);
  if (sameFilter(next, getActiveFocusFilter())) return;
  setFocusFilter(next);
}

/**
 * Reads the filter now, then again whenever the extension says it has rewritten it.
 *
 * Watching starts before the first read because the read is idempotent and the other order
 * has a window in it: a Focus that changed between the two would be missed until the next
 * transition.
 *
 * Called once at launch. `getLiveAccountIds` is a callback because the account list is not
 * final when this runs and changes afterwards.
 */
export function startFocusFilterWatcher(getLiveAccountIds: () => readonly AccountId[]): void {
  const source = focusNotificationSource() ?? {};
  watchFocusFilterNotification(source, FOCUS_NOTIFICATION, () => {
    reloadFocusFilter(getLiveAccountIds());
  });
  reloadFocusFilter(getLiveAccountIds());
}

let currentFilter: FocusFilterState | null = null;
const listeners = new Set<FocusFilterChangeCallback>();

/** The active filter, or null when no Focus is filtering Magical. */
export function getActiveFocusFilter(): FocusFilterState | null {
  return currentFilter
    ? {
        ...currentFilter,
        activeAccounts: [...currentFilter.activeAccounts],
        activeCalendars: [...currentFilter.activeCalendars],
      }
    : null;
}

/**
 * Replaces the active filter.
 *
 * Both lists empty is no filter rather than silence everywhere. The picker starts with
 * everything on, so the only way to reach it is a filter written before the app knew of
 * any account.
 */
export function setFocusFilter(filter: FocusFilterState | null): void {
  const names = filter ? filter.activeAccounts.length + filter.activeCalendars.length : 0;

  currentFilter =
    filter && names > 0
      ? {
          activeAccounts: [...filter.activeAccounts],
          activeCalendars: [...filter.activeCalendars],
          preventAccess: Boolean(filter.preventAccess),
          isFilterActive: true,
        }
      : null;

  log.info(
    currentFilter
      ? `Filter active; ${currentFilter.activeAccounts.length} account(s) and ${currentFilter.activeCalendars.length} calendar(s) stay on`
      : 'No filter; everything stays on',
  );

  for (const listener of listeners) {
    try {
      listener(getActiveFocusFilter());
    } catch (err) {
      log.error('Listener error:', err);
    }
  }
}

/** Subscribe to filter changes. Returns an unsubscribe function. */
export function onFocusFilterChanged(callback: FocusFilterChangeCallback): () => void {
  listeners.add(callback);
  return () => listeners.delete(callback);
}

/** Drops every listener. For test cleanup. */
export function clearFocusFilterListeners(): void {
  listeners.clear();
}

/**
 * Whether the active filter silences this calendar.
 *
 * A Focus can only silence. It never un-mutes a calendar the user turned off in Settings,
 * which is why that set is not consulted here: the caller combines the two, and each can
 * only take a calendar away.
 *
 * The account is optional, and does two things when given. It decides whether the account
 * is wholly on, and it reconciles the primary calendar's several names — Google reports it
 * as `primary`, as the account id, or as the account's own email address depending on
 * which endpoint returned the event.
 */
export function isCalendarSilencedByFocus(
  calendarId: string,
  accountId: AccountId,
  account?: CalendarAccount,
): boolean {
  if (!currentFilter) return false;
  if (!currentFilter.activeAccounts.includes(accountId)) return true;

  const active = new Set(currentFilter.activeCalendars);
  const isOn = (id: string): boolean => active.has(`${accountId}|${id}`);

  if (account && isWhollyActive(account, active)) return false;
  if (isOn(calendarId)) return false;
  if (!account) return true;

  if (isOn(resolveCanonicalCalendarId(calendarId, account))) return false;

  // The primary calendar only. A secondary calendar's id is already unique within its
  // account.
  const primaryEmail = resolvePrimaryEmail(account);
  const isPrimary =
    calendarId === 'primary' || calendarId === account.id || calendarId === primaryEmail;
  if (!isPrimary) return true;

  return !['primary', account.id, primaryEmail].some(isOn);
}

/**
 * Resolves which of the given calendars are silenced by the active Focus filter.
 *
 * Empty when no filter is active, so the caller can treat that as nothing silenced.
 */
export function getSilencedCalendars(
  calendars: { id: string; accountId: AccountId }[],
  accounts?: CalendarAccount[],
): { accountId: AccountId; calendarId: string }[] {
  if (!currentFilter) return [];
  const accountMap = new Map((accounts ?? []).map((a) => [a.id, a]));
  const silenced: { accountId: AccountId; calendarId: string }[] = [];
  for (const cal of calendars) {
    if (isCalendarSilencedByFocus(cal.id, cal.accountId, accountMap.get(cal.accountId))) {
      silenced.push({ accountId: cal.accountId, calendarId: cal.id });
    }
  }
  return silenced;
}

/**
 * Whether every calendar this account has is on.
 *
 * Such an account is treated as wholly on, so a calendar added to it later is audible
 * rather than silenced: the filter is a list fixed when it was configured and a new
 * calendar cannot be in it, and this is the case where the user plainly did not mean to
 * hold anything back. An account they have partly filtered is one they are curating, so a
 * new calendar there stays quiet until they say otherwise.
 *
 * An account whose calendars have not been discovered counts as wholly on. There was
 * nothing to tick, so silence would be the app's decision rather than the user's.
 */
function isWhollyActive(account: CalendarAccount, active: ReadonlySet<string>): boolean {
  const owned = account.calendars ?? [];
  if (owned.length === 0) return true;
  return owned.every((calendar) => active.has(`${account.id}|${calendar.id}`));
}

/** Whether a Focus filter is holding anything back at all. */
export function isFocusFilterActive(): boolean {
  return currentFilter !== null;
}

/**
 * Whether the filter has silenced everything this account has.
 *
 * The only account-level state there is, because a switcher segment is one account: an
 * account with even one calendar left on stays fully available. Such an account shows a
 * dimmed dot, and is greyed out and unselectable when the filter asks for that.
 */
export function isAccountSilencedByFocus(account: CalendarAccount): boolean {
  if (!currentFilter) return false;
  if (!currentFilter.activeAccounts.includes(account.id)) return true;

  const owned = account.calendars ?? [];
  if (owned.length === 0) return false;
  return owned.every((calendar) => isCalendarSilencedByFocus(calendar.id, account.id, account));
}

/**
 * Whether this account is not merely quiet but out of reach.
 *
 * Never the account you are looking at. A filter that silenced every account would
 * otherwise grey out all of them at once and leave the window with nowhere to go, and the
 * way back is System Settings, which is a poor place to discover you need to be.
 */
export function isAccountDisabledByFocus(
  account: CalendarAccount,
  activeAccountId?: AccountId,
): boolean {
  if (!currentFilter?.preventAccess) return false;
  if (account.id === activeAccountId) return false;
  return isAccountSilencedByFocus(account);
}
