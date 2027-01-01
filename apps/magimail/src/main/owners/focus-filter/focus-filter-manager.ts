import { app } from 'electron';

import {
  createFocusFilterManager,
  focusFilterCandidatePaths,
  isDemoMode,
  parseAccountIdList,
  pruneFocusFilterEntries,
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
  const { ids: named, invalid } = parseAccountIdList(json?.activeAccountIds);
  if (invalid > 0) {
    log.warn(`Dropped ${invalid} filter account entry/entries with no valid account id`);
  }

  const kept = pruneFocusFilterEntries(named, liveAccountIds, (id) => id);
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

const manager = createFocusFilterManager<FocusFilterState>({
  notificationName: FOCUS_NOTIFICATION,
  paths: () =>
    focusFilterCandidatePaths({
      // The container is shared whatever profile is in use, so a demo that read it would
      // pick up the real install's filter. `appGroupContainerPath` gates that too; the
      // check is here so this function does not depend on which of the two apps it is in.
      groupContainerPath: isDemoMode() ? null : appGroupContainerPath(),
      userDataPath: app.getPath('userData'),
    }),
  notificationSource: () => focusNotificationSource(),
  parse: focusFilterFromFile,
  same: sameFilter,
  clone: (filter) => ({
    ...filter,
    activeAccountIds: [...filter.activeAccountIds],
  }),
  normalise: (filter) =>
    filter && filter.activeAccountIds.length > 0
      ? {
          activeAccountIds: [...filter.activeAccountIds],
          disableExcludedAccounts: Boolean(filter.disableExcludedAccounts),
          isFilterActive: true,
        }
      : null,
  describe: (filter) =>
    filter
      ? `Filter active; ${filter.activeAccountIds.length} account(s) stay on, excluded accounts ${filter.disableExcludedAccounts ? 'disabled' : 'silenced'}`
      : 'No filter; everything stays on',
});

/**
 * Reads the filter the extension last wrote, prunes it, and applies it.
 *
 * A filter matching the one already held is not applied again. `AccountsManager.setFocusFilter`
 * announces an account change so the menu, the tray and the badge redraw, and that announcement
 * arrives back here through `onAccountsChanged`; without this guard the two would call each other
 * until the stack ran out.
 */
export function reloadFocusFilter(liveAccountIds: readonly AccountId[]): void {
  manager.reload(liveAccountIds);
}

/**
 * Reads the filter now, then again whenever the extension says it has rewritten it.
 *
 * Reading before watching would miss a Focus that changed in between, and watching before
 * reading would trust a notification for a file the app has not seen; the read is idempotent,
 * so watching first and reading second is the order with no window in it.
 *
 * Called once at launch. `getLiveAccountIds` is a callback because the account list is not
 * final when this runs and changes afterwards.
 */
export function startFocusFilterWatcher(getLiveAccountIds: () => readonly AccountId[]): void {
  manager.startWatcher(getLiveAccountIds);
}

/** Get a copy of the current active Focus Filter, or null if no filter is active. */
export function getActiveFocusFilter(): FocusFilterState | null {
  return manager.getActive();
}

/** Update the active Focus Filter state. Setting activeAccountIds to empty clears the filter. */
export function setFocusFilter(filter: FocusFilterState | null): void {
  manager.set(filter);
}

/** Subscribe to Focus Filter changes. Returns an unsubscribe function. */
export function onFocusFilterChanged(callback: FocusFilterChangeCallback): () => void {
  return manager.onChanged(callback);
}

/** Remove all listeners (mainly for test cleanup). */
export function clearFocusFilterListeners(): void {
  manager.clearListeners();
}

/** Check whether an account's notifications are muted by the active Focus Filter. */
export function isAccountMutedByFocus(accountId: AccountId): boolean {
  const filter = manager.getActive();
  if (!filter || filter.activeAccountIds.length === 0) {
    return false;
  }
  return !filter.activeAccountIds.includes(accountId);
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
  const filter = manager.getActive();
  if (!filter?.disableExcludedAccounts) return false;
  return isAccountExcludedByFocus(accountId);
}
