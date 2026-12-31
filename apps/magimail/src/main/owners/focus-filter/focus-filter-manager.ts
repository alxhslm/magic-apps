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

import { focusNotificationSource } from '../../native/native-addon.js';
import { appGroupContainerPath } from '../../native/native-widgets.js';

const log = createLogger('FocusFilter');

/**
 * The name `MagimailAppIntents.appex` posts after it rewrites `focus-filter.json`.
 *
 * It carries no payload: a sandboxed process cannot deliver a `userInfo` dictionary over
 * `DistributedNotificationCenter`, so the name is the whole signal and the file is the
 * state.
 */
const FOCUS_NOTIFICATION = 'com.alexhaslam.magimail.focusFilterChanged';

export interface FocusFilterState {
  activeAccountIds: AccountId[];
  /**
   * Whether excluded accounts are made unreachable as well as silenced.
   *
   * Off (the default) they stay fully usable and are only de-emphasised in the
   * switcher and the Accounts menu. On, they are greyed out and cannot be
   * selected. Either way they keep their place in both lists — see
   * `docs/magimail/focus-filters.md` for why nothing is ever removed.
   */
  disableExcludedAccounts: boolean;
  isFilterActive?: boolean;
}

export type FocusFilterChangeCallback = (filter: FocusFilterState | null) => void;

/** The accounts a Focus Filter includes, or every account when no filter is active. */
export function filterAccountsByFocus<T extends { id: AccountId }>(
  accounts: readonly T[],
  filter: FocusFilterState | null,
): T[] {
  if (!filter || filter.activeAccountIds.length === 0) return [...accounts];
  return accounts.filter((account) => filter.activeAccountIds.includes(account.id));
}

let currentFilter: FocusFilterState | null = null;
const listeners = new Set<FocusFilterChangeCallback>();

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
  // up the real install's filter. `appGroupContainerPath` gates that too; the check is here
  // so this function does not depend on which of the two apps it is in.
  const group = isDemoMode() ? null : appGroupContainerPath();
  return [
    group ? path.join(group, 'focus-filter.json') : null,
    path.join(app.getPath('userData'), 'focus-filter.json'),
  ];
}

/**
 * Turns the extension's file into the filter the app holds.
 *
 * The stored Focus names accounts, and an account removed since leaves an entry pointing
 * at nothing. A filter naming only that account would mute every account that remains,
 * with nothing on screen to say why, so entries for accounts this app no longer has are
 * dropped. An empty `liveAccountIds` is "not known yet" rather than "all removed", and
 * prunes nothing.
 */
export function focusFilterFromFile(
  json: Record<string, unknown> | null,
  liveAccountIds: readonly AccountId[],
): FocusFilterState | null {
  const raw = Array.isArray(json?.activeAccountIds) ? (json.activeAccountIds as unknown[]) : [];
  const named: AccountId[] = [];
  let invalid = 0;
  for (const value of raw) {
    const id = parseAccountId(value);
    if (id) named.push(id);
    else invalid += 1;
  }
  if (invalid > 0) {
    log.warn(`Dropped ${invalid} filter account entry/entries with no valid account id`);
  }

  const live = new Set<AccountId>(liveAccountIds);
  const kept = live.size > 0 ? named.filter((id) => live.has(id)) : named;
  if (kept.length !== named.length) {
    log.info(`Dropped filter entries for ${named.length - kept.length} removed account(s)`);
  }

  return kept.length > 0
    ? { activeAccountIds: kept, disableExcludedAccounts: json?.disableExcludedAccounts === true }
    : null;
}

/** Whether two filters would silence the same accounts, in the same way. */
function sameFilter(a: FocusFilterState | null, b: FocusFilterState | null): boolean {
  if (!a || !b) return a === b;
  return (
    a.disableExcludedAccounts === b.disableExcludedAccounts &&
    a.activeAccountIds.length === b.activeAccountIds.length &&
    a.activeAccountIds.every((id, index) => id === b.activeAccountIds[index])
  );
}

/**
 * Reads the filter the extension last wrote, prunes it, and applies it.
 *
 * A filter matching the one already held is not applied again. `AccountsManager.setFocusFilter`
 * announces an account change so the menu, the tray and the badge redraw, and that announcement
 * arrives back here through `onAccountsChanged`; without this guard the two would call each other
 * until the stack ran out.
 */
export function reloadFocusFilter(liveAccountIds: readonly AccountId[]): void {
  const next = focusFilterFromFile(readFocusFilterFile(focusFilterPaths()), liveAccountIds);
  if (sameFilter(next, getActiveFocusFilter())) return;
  setFocusFilter(next);
}

/**
 * Reads the filter now, then again whenever the extension says it has rewritten it.
 *
 * Reading before watching would miss a Focus that changed in between, and watching before
 * reading would trust a notification for a file the app has not seen; the read is
 * idempotent, so watching first and reading second is the order with no window in it.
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

/**
 * Get a copy of the current active Focus Filter, or null if no filter is active.
 */
export function getActiveFocusFilter(): FocusFilterState | null {
  return currentFilter
    ? { ...currentFilter, activeAccountIds: [...currentFilter.activeAccountIds] }
    : null;
}

/**
 * Update the active Focus Filter state. Setting activeAccountIds to empty clears the filter.
 */
export function setFocusFilter(filter: FocusFilterState | null): void {
  const next =
    filter && filter.activeAccountIds.length > 0
      ? {
          activeAccountIds: [...filter.activeAccountIds],
          disableExcludedAccounts: Boolean(filter.disableExcludedAccounts),
          isFilterActive: true,
        }
      : null;
  if (sameFilter(next, currentFilter)) return;
  currentFilter = next;

  // The report is "notifications stopped for my work account", and until this
  // line nothing on either side of Magimail said a filter was on at all.
  log.info(
    currentFilter
      ? `Filter active; ${currentFilter.activeAccountIds.length} account(s) stay on, excluded accounts ${currentFilter.disableExcludedAccounts ? 'disabled' : 'silenced'}`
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

/**
 * Subscribe to Focus Filter changes. Returns an unsubscribe function.
 */
export function onFocusFilterChanged(callback: FocusFilterChangeCallback): () => void {
  listeners.add(callback);
  return () => listeners.delete(callback);
}

/**
 * Remove all listeners (mainly for test cleanup).
 */
export function clearFocusFilterListeners(): void {
  listeners.clear();
}

/**
 * Check whether an account's notifications are muted by the active Focus Filter.
 */
export function isAccountMutedByFocus(accountId: AccountId): boolean {
  if (!currentFilter || currentFilter.activeAccountIds.length === 0) {
    return false;
  }
  return !currentFilter.activeAccountIds.includes(accountId);
}

/**
 * Whether an account falls outside the active Focus Filter.
 *
 * Excluded accounts are silenced and drop out of the glanceable surfaces (menu
 * bar, widgets, dock badge). They are still listed in the switcher and the
 * Accounts menu, de-emphasised.
 */
export function isAccountExcludedByFocus(accountId: AccountId): boolean {
  return isAccountMutedByFocus(accountId);
}

/**
 * Whether an account is excluded *and* the filter was asked to disable rather
 * than merely de-emphasise, making it unselectable.
 */
export function isAccountDisabledByFocus(accountId: AccountId): boolean {
  if (!currentFilter?.disableExcludedAccounts) return false;
  return isAccountExcludedByFocus(accountId);
}
