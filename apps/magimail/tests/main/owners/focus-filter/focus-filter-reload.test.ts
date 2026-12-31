import type { AccountId } from '@magic-apps/core';
import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * A re-read that changes nothing must not notify.
 *
 * `AccountsManager.setFocusFilter` announces an account change so the menu, the tray and the
 * badge redraw, and `main.ts` answers that announcement with a re-read. If a re-read notifies
 * unconditionally the two call each other until the stack runs out, which is what happened
 * once on this branch: 4,264 applications from a single startup read.
 */

const fileExists = vi.fn();
const fileContents = vi.fn();

vi.mock('node:fs', () => ({
  existsSync: (path: string) => fileExists(path),
  readFileSync: (path: string) => fileContents(path),
}));

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/focus-filter-reload-test' } }));

vi.mock('../../../../src/main/native/native-widgets.js', () => ({
  appGroupContainerPath: () => null,
}));

vi.mock('../../../../src/main/native/native-addon.js', () => ({
  focusNotificationSource: () => null,
}));

const { reloadFocusFilter, setFocusFilter, onFocusFilterChanged, clearFocusFilterListeners } =
  await import('../../../../src/main/owners/focus-filter/focus-filter-manager.js');

const writeFilter = (value: unknown): void => {
  fileExists.mockReturnValue(true);
  fileContents.mockReturnValue(JSON.stringify(value));
};

beforeEach(() => {
  clearFocusFilterListeners();
  setFocusFilter(null);
  fileExists.mockReset();
  fileContents.mockReset();
});

describe('reloadFocusFilter', () => {
  it('notifies once when the file has not changed', () => {
    writeFilter({ activeAccountIds: ['acc_work'], disableExcludedAccounts: false });
    const seen: unknown[] = [];
    onFocusFilterChanged((filter) => seen.push(filter));

    reloadFocusFilter(['acc_work' as AccountId]);
    reloadFocusFilter(['acc_work' as AccountId]);
    reloadFocusFilter(['acc_work' as AccountId]);

    expect(seen).toHaveLength(1);
  });

  it('notifies again when the file changes', () => {
    writeFilter({ activeAccountIds: ['acc_work'], disableExcludedAccounts: false });
    const seen: unknown[] = [];
    onFocusFilterChanged((filter) => seen.push(filter));

    reloadFocusFilter(['acc_work' as AccountId]);
    writeFilter({ activeAccountIds: ['acc_work'], disableExcludedAccounts: true });
    reloadFocusFilter(['acc_work' as AccountId]);

    expect(seen).toHaveLength(2);
  });

  it('notifies when the filter is cleared and again when it returns', () => {
    writeFilter({ activeAccountIds: ['acc_work'], disableExcludedAccounts: false });
    const seen: unknown[] = [];
    onFocusFilterChanged((filter) => seen.push(filter));

    reloadFocusFilter(['acc_work' as AccountId]);
    fileExists.mockReturnValue(false);
    reloadFocusFilter(['acc_work' as AccountId]);
    writeFilter({ activeAccountIds: ['acc_work'], disableExcludedAccounts: false });
    reloadFocusFilter(['acc_work' as AccountId]);

    expect(seen).toHaveLength(3);
    expect(seen[1]).toBeNull();
  });

  it('says nothing at all when there was no filter and there still is none', () => {
    fileExists.mockReturnValue(false);
    const seen: unknown[] = [];
    onFocusFilterChanged((filter) => seen.push(filter));

    reloadFocusFilter(['acc_work' as AccountId]);
    reloadFocusFilter(['acc_work' as AccountId]);

    expect(seen).toHaveLength(0);
  });
});
