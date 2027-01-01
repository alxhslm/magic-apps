/**
 * The account date lock.
 *
 * Keeps every loaded account on the active account's timeframe and date while it
 * is on. Ephemeral: the toolbar toggles it and every launch starts it off. The
 * background-action host owns the coalescing and the page moves; the controller
 * owns the switch, the remembered route and the weekday comparison that feeds the
 * warning. It reads the view only through its port, so the route rules and this
 * controller are testable without a window.
 */
import type { AccountId } from '@magic-apps/core';
import { createLogger } from '@magic-apps/core/logger';
import { parseCalendarRoute } from '../../lib/calendar-routes.js';
import {
  resolveActiveRoute,
  weekdayMismatchOthers,
  otherAccountIds,
  type DateLockRoute,
} from '../../lib/date-lock-rules.js';

const log = createLogger('Accounts');

/** How the controller reaches the window it keeps in step. */
export interface DateLockPort {
  /** The account on screen. */
  activeAccountId(): AccountId | undefined;
  /** One account's live view URL, or undefined when its renderer is not alive. */
  viewUrl(accountId: AccountId): string | undefined;
  /** Every account the pool has built a view for, in pool order. */
  poolAccountIds(): AccountId[];
  /** The accounts that currently hold a live renderer. */
  loadedAccountIds(): AccountId[];
  /** A configured account's display name, for the weekday warning. */
  accountName(accountId: AccountId): string | undefined;
  /** The persisted `firstWeekdayByAccount` value for one account. */
  storedFirstWeekday(accountId: AccountId): number | undefined;
  /** Moves one loaded background account to the active account's timeframe and date. */
  navigateAccount(accountId: AccountId, timeframe: string, dateStr: string): void;
}

export class DateLockController {
  /** Each account's Start of the week as Apple's weekday number, once it has reported one. */
  private readonly firstWeekdays = new Map<AccountId, number>();
  /**
   * The active account's last reported timeframe and date, for accounts that load
   * later. The account id keeps a switch to an unloaded account from reusing the
   * previous account's date before the new one has reported.
   */
  private activeViewRoute: { accountId: AccountId; timeframe: string; dateStr: string } | undefined;
  /** Whether moving the active account moves every other loaded account. */
  private enabled = false;

  constructor(private readonly port: DateLockPort) {}

  /** Whether loaded accounts follow the active account's date and timeframe. */
  public isKeepingAccountsOnSameDate(): boolean {
    return this.enabled;
  }

  /**
   * Turns the account date lock on or off for this run.
   *
   * Turning it on moves the other loaded accounts straight to the active account's
   * last reported route, since the user expects the lock to take effect where they
   * are now.
   */
  public setKeepingAccountsOnSameDate(enabled: boolean): void {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    log.info(`Account date lock ${enabled ? 'on' : 'off'}`);
    const activeId = this.port.activeAccountId();
    if (!enabled || !activeId) return;
    const route = this.currentActiveRoute();
    if (route) {
      this.syncAccountsToActiveRoute(activeId, route.timeframe, route.dateStr);
    }
  }

  /** Flips the date lock and returns its new state for the toolbar button. */
  public toggleKeepingAccountsOnSameDate(): boolean {
    this.setKeepingAccountsOnSameDate(!this.enabled);
    return this.enabled;
  }

  /**
   * The active view's route, preferring the URL on screen over the last report.
   *
   * The seen URL is more current than a report that is still being debounced, so
   * it wins whenever it names a date; a route without a date falls back to the
   * report, which is what a background account opens on.
   */
  public currentActiveRoute(): DateLockRoute | undefined {
    const activeId = this.port.activeAccountId();
    const urlRoute = activeId ? parseCalendarRoute(this.port.viewUrl(activeId) ?? null) : null;
    const reported =
      this.activeViewRoute && this.activeViewRoute.accountId === activeId
        ? this.activeViewRoute
        : undefined;
    return resolveActiveRoute(urlRoute, reported);
  }

  /**
   * Applies what one account's view reported: its Start of the week for the
   * warning, and, when the reporting account is on screen, its route for the lock.
   */
  public reportActiveView(
    accountId: AccountId,
    timeframe: string | undefined,
    dateStr: string | undefined,
    firstWeekday: number | undefined,
  ): void {
    if (typeof firstWeekday === 'number' && firstWeekday >= 1 && firstWeekday <= 7) {
      this.firstWeekdays.set(accountId, firstWeekday);
    }
    if (accountId !== this.port.activeAccountId() || !timeframe || !dateStr) return;
    this.activeViewRoute = { accountId, timeframe, dateStr };
    if (this.enabled) this.syncAccountsToActiveRoute(accountId, timeframe, dateStr);
  }

  /** Records the active account's route from a page link, without moving anyone. */
  public recordActiveRoute(accountId: AccountId, timeframe: string, dateStr: string): void {
    if (accountId !== this.port.activeAccountId() || !timeframe || !dateStr) return;
    this.activeViewRoute = { accountId, timeframe, dateStr };
  }

  /**
   * Moves the other loaded accounts straight from an in-page navigation.
   *
   * The commoner of the two paths: Calendar changes period without loading a page,
   * so this syncs off the URL before the debounced report arrives. A page that is
   * not on the dated grid has no route to move to, and the caller already dropped
   * it.
   */
  public syncFromActiveNavigation(accountId: AccountId, timeframe: string, dateStr: string): void {
    if (!this.enabled || accountId !== this.port.activeAccountId() || !timeframe || !dateStr) {
      return;
    }
    this.activeViewRoute = { accountId, timeframe, dateStr };
    this.syncAccountsToActiveRoute(accountId, timeframe, dateStr);
  }

  /** Moves the other loaded accounts to the newly selected account's date. */
  public syncOtherAccountsToActiveDate(sourceId: AccountId): void {
    if (!this.enabled) return;
    const route = this.currentActiveRoute();
    if (route) this.syncAccountsToActiveRoute(sourceId, route.timeframe, route.dateStr);
  }

  /** Drops the remembered route, when the account on screen has none to remember. */
  public clearActiveRoute(): void {
    this.activeViewRoute = undefined;
  }

  /** Releases the reported week starts for an account the store no longer has. */
  public forgetAccount(accountId: AccountId): void {
    this.firstWeekdays.delete(accountId);
  }

  /**
   * Loaded accounts whose week starts on a different day from the active account's.
   *
   * Weekly views cannot show the same seven dates when their Start of the week
   * settings differ, so the toolbar warns when switching the lock on in that case.
   */
  public dateLockWeekdayMismatch():
    | {
        activeAccountName: string;
        activeFirstWeekday: number;
        others: { accountName: string; firstWeekday: number }[];
      }
    | undefined {
    const activeId = this.port.activeAccountId();
    if (!activeId) return undefined;
    const activeFirstWeekday =
      this.firstWeekdays.get(activeId) ?? this.port.storedFirstWeekday(activeId);
    if (activeFirstWeekday === undefined) return undefined;
    const others = weekdayMismatchOthers({
      activeFirstWeekday,
      accounts: this.port
        .loadedAccountIds()
        .filter((id) => id !== activeId)
        .map((id) => ({
          accountId: id,
          accountName: this.port.accountName(id) ?? id,
          firstWeekday: this.firstWeekdays.get(id) ?? this.port.storedFirstWeekday(id),
        })),
    });
    if (others.length === 0) return undefined;
    return {
      activeAccountName: this.port.accountName(activeId) ?? activeId,
      activeFirstWeekday,
      others: others.map((row) => ({
        accountName: row.accountName,
        firstWeekday: row.firstWeekday,
      })),
    };
  }

  /** Applies the active account's report to every other loaded account. */
  private syncAccountsToActiveRoute(sourceId: AccountId, timeframe: string, dateStr: string): void {
    let others = 0;
    for (const accountId of otherAccountIds(this.port.poolAccountIds(), sourceId)) {
      others += 1;
      this.port.navigateAccount(accountId, timeframe, dateStr);
    }
    log.info(
      `Date lock: ${sourceId} reported ${timeframe} ${dateStr}; ${others} other loaded account(s)`,
    );
  }
}
