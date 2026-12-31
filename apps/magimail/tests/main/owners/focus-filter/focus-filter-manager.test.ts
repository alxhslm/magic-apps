import type { AccountId } from '@magic-apps/core';
import { describe, it, expect, beforeEach } from 'vitest';
import {
  getActiveFocusFilter,
  setFocusFilter,
  onFocusFilterChanged,
  clearFocusFilterListeners,
  focusFilterFromFile,
  isAccountMutedByFocus,
  isAccountExcludedByFocus,
  isAccountDisabledByFocus,
  type FocusFilterState,
} from '../../../../src/main/owners/focus-filter/focus-filter-manager.js';

describe('FocusFilterManager', () => {
  beforeEach(() => {
    clearFocusFilterListeners();
    setFocusFilter(null);
  });

  it('starts with no active focus filter', () => {
    expect(getActiveFocusFilter()).toBeNull();
    expect(isAccountMutedByFocus('account_work' as AccountId)).toBe(false);
    expect(isAccountDisabledByFocus('account_work' as AccountId)).toBe(false);
  });

  it('sets and activates a focus filter', () => {
    const filter: FocusFilterState = {
      activeAccountIds: ['account_work' as AccountId],
      disableExcludedAccounts: true,
    };
    setFocusFilter(filter);

    const active = getActiveFocusFilter();
    expect(active).toEqual({
      activeAccountIds: ['account_work'],
      disableExcludedAccounts: true,
      isFilterActive: true,
    });

    expect(isAccountMutedByFocus('account_work' as AccountId)).toBe(false);
    expect(isAccountMutedByFocus('account_personal' as AccountId)).toBe(true);

    expect(isAccountDisabledByFocus('account_work' as AccountId)).toBe(false);
    expect(isAccountDisabledByFocus('account_personal' as AccountId)).toBe(true);
  });

  it('mutes and excludes, but does not disable, when disableExcludedAccounts is false', () => {
    setFocusFilter({
      activeAccountIds: ['account_work' as AccountId],
      disableExcludedAccounts: false,
    });

    expect(isAccountMutedByFocus('account_work' as AccountId)).toBe(false);
    expect(isAccountMutedByFocus('account_personal' as AccountId)).toBe(true);

    // Excluded -- so silenced and dropped from the glanceable surfaces -- but
    // still fully reachable in the switcher.
    expect(isAccountExcludedByFocus('account_personal' as AccountId)).toBe(true);
    expect(isAccountDisabledByFocus('account_work' as AccountId)).toBe(false);
    expect(isAccountDisabledByFocus('account_personal' as AccountId)).toBe(false);
  });

  it('clears focus filter when passed null or empty accounts array', () => {
    setFocusFilter({
      activeAccountIds: ['account_work' as AccountId],
      disableExcludedAccounts: true,
    });
    expect(getActiveFocusFilter()).not.toBeNull();

    setFocusFilter({
      activeAccountIds: [],
      disableExcludedAccounts: false,
    });
    expect(getActiveFocusFilter()).toBeNull();
    expect(isAccountMutedByFocus('account_personal' as AccountId)).toBe(false);
    expect(isAccountDisabledByFocus('account_personal' as AccountId)).toBe(false);
  });

  it('notifies subscribers on filter changes', () => {
    const events: (FocusFilterState | null)[] = [];
    const unsubscribe = onFocusFilterChanged((filter) => {
      events.push(filter);
    });

    setFocusFilter({
      activeAccountIds: ['acc1' as AccountId, 'acc2' as AccountId],
      disableExcludedAccounts: true,
    });
    setFocusFilter(null);

    expect(events.length).toBe(2);
    expect(events[0]?.activeAccountIds).toEqual(['acc1', 'acc2']);
    expect(events[1]).toBeNull();

    unsubscribe();
    setFocusFilter({ activeAccountIds: ['acc3' as AccountId], disableExcludedAccounts: false });
    expect(events.length).toBe(2);
  });
});

describe('focusFilterFromFile', () => {
  it('reads the two keys the extension writes', () => {
    expect(
      focusFilterFromFile({ activeAccountIds: ['acc_work'], disableExcludedAccounts: true }, [
        'acc_work' as AccountId,
      ]),
    ).toEqual({ activeAccountIds: ['acc_work'], disableExcludedAccounts: true });
  });

  it('treats a missing file as no filter', () => {
    expect(focusFilterFromFile(null, ['acc_work' as AccountId])).toBeNull();
  });

  it('drops an account that has gone', () => {
    expect(
      focusFilterFromFile(
        { activeAccountIds: ['acc_work', 'acc_gone'], disableExcludedAccounts: false },
        ['acc_work' as AccountId],
      ),
    ).toEqual({ activeAccountIds: ['acc_work'], disableExcludedAccounts: false });
  });

  it('leaves no filter when the only account named has gone', () => {
    // Nothing left to point at: the filter must stop muting every account that remains
    // rather than locking the user out with no explanation.
    expect(
      focusFilterFromFile({ activeAccountIds: ['acc_gone'], disableExcludedAccounts: true }, [
        'acc_work' as AccountId,
      ]),
    ).toBeNull();
  });

  it('prunes nothing before the accounts are known', () => {
    expect(
      focusFilterFromFile({ activeAccountIds: ['acc_work'], disableExcludedAccounts: false }, []),
    ).toEqual({ activeAccountIds: ['acc_work'], disableExcludedAccounts: false });
  });

  it('ignores an account id that is not a string', () => {
    expect(
      focusFilterFromFile({ activeAccountIds: ['acc_work', 7], disableExcludedAccounts: false }, [
        'acc_work' as AccountId,
      ]),
    ).toEqual({ activeAccountIds: ['acc_work'], disableExcludedAccounts: false });
  });
});
