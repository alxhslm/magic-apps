/**
 * The pure route rules behind the account date lock.
 *
 * The window controller owns the state these compare; the background-action host
 * owns the coalescing and the actual page moves. What stays here is the decision
 * itself, so each rule can be tested without a window.
 */
import type { AccountId } from '@magic-apps/core';
import type { CalendarRouteInfo } from './calendar-routes.js';

export interface DateLockRoute {
  timeframe: string;
  dateStr: string;
}

/**
 * The route the date lock moves other accounts to.
 *
 * The view's own URL wins when it names a date, because it is always more current
 * than the last report; a route without a date (Tasks, search, an editor) has
 * nothing to move to, so the last report stands.
 */
export function resolveActiveRoute(
  urlRoute: CalendarRouteInfo | null,
  reported: DateLockRoute | undefined,
): DateLockRoute | undefined {
  if (urlRoute?.dateStr) return { timeframe: urlRoute.timeframe, dateStr: urlRoute.dateStr };
  return reported ? { timeframe: reported.timeframe, dateStr: reported.dateStr } : undefined;
}

export interface WeekdayAccount {
  accountId: AccountId;
  accountName: string;
  firstWeekday?: number;
}

export interface WeekdayMismatchRow {
  accountId: AccountId;
  accountName: string;
  firstWeekday: number;
}

/**
 * The loaded accounts whose Start of the week differs from the active account's.
 *
 * Weekly views can only line up across accounts that share Google's Start of the
 * week setting, so these are the ones a weekday warning names. The active account
 * is expected to be left out of `accounts` by the caller, which also knows which
 * accounts are loaded.
 */
export function weekdayMismatchOthers(input: {
  activeFirstWeekday: number | undefined;
  accounts: WeekdayAccount[];
}): WeekdayMismatchRow[] {
  if (input.activeFirstWeekday === undefined) return [];
  const others: WeekdayMismatchRow[] = [];
  for (const account of input.accounts) {
    if (account.firstWeekday === undefined || account.firstWeekday === input.activeFirstWeekday) {
      continue;
    }
    others.push({
      accountId: account.accountId,
      accountName: account.accountName,
      firstWeekday: account.firstWeekday,
    });
  }
  return others;
}

/** The other pool accounts a date-lock move applies to, in pool order. */
export function otherAccountIds(
  poolAccountIds: readonly AccountId[],
  sourceId: AccountId,
): AccountId[] {
  return poolAccountIds.filter((id) => id !== sourceId);
}
