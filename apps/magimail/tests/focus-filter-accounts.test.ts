import type { AccountConfig, AccountId } from '@magic-apps/core';
import { calculateAggregateBadge } from '@magic-apps/core';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { BaseWindow } from 'electron';
import { AccountsManager } from '../src/accounts-manager.js';
import { MailboxSources } from '../src/mailbox/index.js';
import { makeFakeSettingsStore } from './helpers/fake-settings-store.js';
import { makeAccountStore } from './helpers/fake-accounts.js';
import { updateNativeToolbarAccounts } from '../src/native-toolbar.js';
import { updateDockBadge, type ArrivalBadgeState } from '../src/dock.js';

const dockStore = {
  loadSettings: () => ({ dockBadgeMode: 'allUnread' as const }),
};
import { filterAccountsByFocus, setFocusFilter } from '../src/focus-filter-manager.js';
import { refreshAccountSurfaces, type AccountSurfacesContext } from '../src/account-surfaces.js';

vi.mock('../src/native-toolbar.js', () => ({
  attachNativeToolbar: vi.fn(),
  updateNativeToolbarAccounts: vi.fn(),
  setNativeToolbarItemEnabled: vi.fn(),
  setNativeToolbarShareUrl: vi.fn(),
  showNativeSharingPicker: vi.fn(),
}));

vi.mock('../src/dock.js', () => ({
  updateDockBadge: vi.fn(),
}));

vi.mock('../src/focus-filter-manager.js', async () => {
  const actual = await vi.importActual<typeof import('../src/focus-filter-manager.js')>(
    '../src/focus-filter-manager.js',
  );
  return {
    ...actual,
    // The real prune re-reads the Focus file, which no test here writes, so a filter
    // these tests set in memory would be cleared by a file that does not exist.
    reloadFocusFilter: vi.fn(),
  };
});

vi.mock('@magic-apps/core', async () => {
  const actual = await vi.importActual<typeof import('@magic-apps/core')>('@magic-apps/core');
  return {
    ...actual,
    injectGmailStyles: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock('electron', async () => {
  const { makeElectronStub, makeWebContentsStub } = await import('./native-stubs.js');
  const electron = makeElectronStub({
    makeWebContents: ({ partition }) =>
      makeWebContentsStub({
        partition,
        url: 'https://mail.google.com/mail/u/0/#inbox',
        overrides: { executeJavaScript: vi.fn().mockResolvedValue(false) },
      }),
  });
  vi.mocked(electron.app.getPath).mockReturnValue('/tmp/test-magimail');
  return electron;
});

describe('AccountsManager Focus Filter Integration', () => {
  let accountsManager: AccountsManager;
  let mailboxes: MailboxSources;
  let mockWindow: BaseWindow;
  let surfaces: AccountSurfacesContext;
  let hooks: ReturnType<typeof makeAttentionHooks>;

  /** Main's side of the wiring, so the attention surfaces are published and observable. */
  function makeAttentionHooks(loadSettings: () => { lastActiveAccountId?: string }) {
    const attention = {
      updateTrayData: vi.fn(),
      refreshWidgetCache: vi.fn(),
      updateDockBadge: (count: number, arrivals?: ArrivalBadgeState) =>
        updateDockBadge(count, dockStore, arrivals),
      getFocusedArrivals: () => mailboxes.getFocusedArrivals(),
      forgetAccounts: vi.fn(),
      publishAttention: vi.fn((focused: AccountConfig[], totalUnread: number) => {
        attention.updateTrayData(focused, totalUnread, { isRestricted: false });
        attention.refreshWidgetCache(focused, totalUnread);
        attention.updateDockBadge(calculateAggregateBadge(focused), attention.getFocusedArrivals());
      }),
      publishTray: vi.fn((focused: AccountConfig[], totalUnread: number) => {
        attention.updateTrayData(focused, totalUnread, { isRestricted: false });
      }),
      publishDockBadge: vi.fn((focused: AccountConfig[], arrivals: ArrivalBadgeState) => {
        attention.updateDockBadge(calculateAggregateBadge(focused), arrivals);
      }),
      loadSettings,
    };
    return attention;
  }
  beforeEach(() => {
    vi.clearAllMocks();
    setFocusFilter(null);
    const settings = makeFakeSettingsStore();
    const store = makeAccountStore([
      {
        id: 'account_personal' as AccountId,
        name: 'Personal',
        partition: 'persist:magimail_personal',
        color: '#a855f7',
        unreadCount: 0,
      },
      {
        id: 'account_work' as AccountId,
        name: 'Work',
        partition: 'persist:magimail_work',
        color: '#3b82f6',
        unreadCount: 0,
      },
    ]);
    mailboxes = new MailboxSources(store, settings);
    mockWindow = new BaseWindow();
    accountsManager = new AccountsManager(
      mockWindow,
      '/mock/preload.js',
      settings,
      store,
      undefined,
      mailboxes,
    );
    accountsManager.initialize();

    // Assertions below reach the dock badge, tray and widget cache through this context,
    // the way main does, rather than through the manager that used to write them.
    hooks = makeAttentionHooks(() => settings.loadSettings());
    surfaces = {
      store,
      attention: hooks,
      navigation: {
        updateApplicationMenu: vi.fn(),
        pushAccounts: vi.fn(),
        pushFocusFilterState: vi.fn(),
      },
      lifecycle: { clearAccountPartition: vi.fn() },
      settings: {
        loadSettings: () => settings.loadSettings(),
        saveSetting: vi.fn(),
      },
    };
    accountsManager.onAccountsChanged = () => refreshAccountSurfaces(surfaces, accountsManager);
    accountsManager.onUnreadChanged = (focused, total) => hooks.publishAttention(focused, total);
  });

  afterEach(() => {
    mailboxes.stopMailboxSources();
    mailboxes.dispose();
    accountsManager.dispose();
  });

  it('keeps every account in the switcher, with and without a filter', () => {
    const all = accountsManager.getAccounts();
    expect(all.length).toBeGreaterThan(1);
    expect(accountsManager.getVisibleAccounts()).toEqual(all);
    expect(accountsManager.getFocusFilter()).toBeNull();

    accountsManager.setFocusFilter({
      activeAccountIds: [all[0].id],
      disableExcludedAccounts: true,
    });

    // Even disabled, an excluded account keeps its place: removing it would
    // leave no way back to that mailbox.
    expect(accountsManager.getVisibleAccounts()).toEqual(all);
  });

  it('reads the process-wide filter even from a manager whose window has gone', () => {
    const all = accountsManager.getAccounts();
    const oldManager = accountsManager;
    oldManager.dispose();

    setFocusFilter({
      activeAccountIds: [all[1].id],
      disableExcludedAccounts: false,
    });

    expect(oldManager.getFocusedAccounts().map((account) => account.id)).toEqual([all[1].id]);
  });

  it('filters a store list the same way when no manager is built', () => {
    const all = accountsManager.getAccounts();
    expect(filterAccountsByFocus(all, null)).toEqual(all);
    expect(
      filterAccountsByFocus(all, {
        activeAccountIds: [all[1].id],
        disableExcludedAccounts: false,
      }).map((account) => account.id),
    ).toEqual([all[1].id]);
  });

  it('narrows the focused list to the accounts the filter includes', () => {
    const all = accountsManager.getAccounts();
    const target = all[0].id;

    accountsManager.setFocusFilter({
      activeAccountIds: [target],
      disableExcludedAccounts: false,
    });

    const focused = accountsManager.getFocusedAccounts();
    expect(focused.length).toBe(1);
    expect(focused[0].id).toBe(target);
  });

  it('marks excluded accounts, and disables them only when asked', () => {
    const all = accountsManager.getAccounts();
    const [included, excluded] = all;

    accountsManager.setFocusFilter({
      activeAccountIds: [included.id],
      disableExcludedAccounts: false,
    });
    expect(accountsManager.isExcludedByFocus(excluded.id)).toBe(true);
    expect(accountsManager.isExcludedByFocus(included.id)).toBe(false);
    expect(accountsManager.isDisabledByFocus(excluded.id)).toBe(false);

    accountsManager.setFocusFilter({
      activeAccountIds: [included.id],
      disableExcludedAccounts: true,
    });
    expect(accountsManager.isDisabledByFocus(excluded.id)).toBe(true);
    expect(accountsManager.isDisabledByFocus(included.id)).toBe(false);
  });

  it('tells the toolbar which accounts to dim and which to disable', () => {
    const all = accountsManager.getAccounts();
    const [included, excluded] = all;

    accountsManager.setFocusFilter({
      activeAccountIds: [included.id],
      disableExcludedAccounts: true,
    });

    const [accounts] = vi.mocked(updateNativeToolbarAccounts).mock.calls.at(-1)!;
    expect(accounts.length).toBe(all.length);
    const sent = (id: string) => accounts.find((a) => a.id === id)!;
    expect(sent(excluded.id).excludedByFocus).toBe(true);
    expect(sent(excluded.id).disabledByFocus).toBe(true);
    expect(sent(included.id).excludedByFocus).toBe(false);
    expect(sent(included.id).disabledByFocus).toBe(false);
  });

  it('does not move you off an account that is merely de-emphasised', () => {
    const all = accountsManager.getAccounts();
    const [acc1, acc2] = all;

    accountsManager.switchAccount(acc2.id);
    accountsManager.setFocusFilter({
      activeAccountIds: [acc1.id],
      disableExcludedAccounts: false,
    });

    // Silenced, dimmed -- but still the account you are reading.
    expect(accountsManager.getActiveAccountId()).toBe(acc2.id);
  });

  it('moves you off an account the filter disables', () => {
    const all = accountsManager.getAccounts();
    const [acc1, acc2] = all;

    accountsManager.switchAccount(acc2.id);
    accountsManager.setFocusFilter({
      activeAccountIds: [acc1.id],
      disableExcludedAccounts: true,
    });

    expect(accountsManager.getActiveAccountId()).toBe(acc1.id);
  });

  it('refuses a keyboard switch to a disabled account but allows a dimmed one', () => {
    const all = accountsManager.getAccounts();
    const [acc1, acc2] = all;
    const indexOfAcc2 = all.findIndex((a) => a.id === acc2.id);

    accountsManager.setFocusFilter({
      activeAccountIds: [acc1.id],
      disableExcludedAccounts: true,
    });
    accountsManager.switchToIndex(indexOfAcc2);
    expect(accountsManager.getActiveAccountId()).not.toBe(acc2.id);

    accountsManager.setFocusFilter({
      activeAccountIds: [acc1.id],
      disableExcludedAccounts: false,
    });
    accountsManager.switchToIndex(indexOfAcc2);
    expect(accountsManager.getActiveAccountId()).toBe(acc2.id);
  });

  it('counts only focused accounts in the dock badge', () => {
    const all = accountsManager.getAccounts();
    const [acc1, acc2] = all;

    accountsManager.handleExternalUnreadUpdate(acc1.id, 5);
    accountsManager.handleExternalUnreadUpdate(acc2.id, 10);
    expect(updateDockBadge).toHaveBeenLastCalledWith(15, dockStore, {
      count: 0,
      incomplete: false,
    });

    // Excluding acc2 drops it from the badge even though it stays in the UI,
    // and even though the filter only de-emphasises rather than disables.
    accountsManager.setFocusFilter({
      activeAccountIds: [acc1.id],
      disableExcludedAccounts: false,
    });
    expect(updateDockBadge).toHaveBeenLastCalledWith(5, dockStore, { count: 0, incomplete: false });

    accountsManager.handleExternalUnreadUpdate(acc2.id, 20);
    expect(updateDockBadge).toHaveBeenLastCalledWith(5, dockStore, { count: 0, incomplete: false });

    accountsManager.setFocusFilter(null);
    expect(updateDockBadge).toHaveBeenLastCalledWith(25, dockStore, {
      count: 0,
      incomplete: false,
    });
  });

  it('writes the attention surfaces once for one switch or Focus change', () => {
    const [acc1, acc2] = accountsManager.getAccounts();

    accountsManager.switchAccount(acc2.id);
    expect(hooks.refreshWidgetCache).toHaveBeenCalledTimes(1);
    expect(hooks.updateTrayData).toHaveBeenCalledTimes(1);

    hooks.refreshWidgetCache.mockClear();
    hooks.updateTrayData.mockClear();

    accountsManager.setFocusFilter({
      activeAccountIds: [acc1.id],
      disableExcludedAccounts: false,
    });
    // Both callbacks reach the publisher, so a second report of the same change would
    // show up here as a duplicate widget cache read.
    expect(hooks.refreshWidgetCache).toHaveBeenCalledTimes(1);
    expect(hooks.updateTrayData).toHaveBeenCalledTimes(1);
  });

  it('publishes once when a Focus disables the active account and forces a switch', () => {
    const [acc1, acc2] = accountsManager.getAccounts();
    accountsManager.switchAccount(acc2.id);
    hooks.refreshWidgetCache.mockClear();
    hooks.updateTrayData.mockClear();

    accountsManager.setFocusFilter({
      activeAccountIds: [acc1.id],
      disableExcludedAccounts: true,
    });

    expect(accountsManager.getActiveAccountId()).toBe(acc1.id);
    expect(hooks.refreshWidgetCache).toHaveBeenCalledTimes(1);
    expect(hooks.updateTrayData).toHaveBeenCalledTimes(1);
  });

  it('marks the badge a floor when any focused account had its feed cut short', () => {
    const [acc1, acc2] = accountsManager.getAccounts();

    accountsManager.handleExternalUnreadUpdate(acc1.id, 5, undefined, 2, false);
    accountsManager.handleExternalUnreadUpdate(acc2.id, 400, undefined, 6, true);
    // One account short of the truth makes the sum short of the truth.
    expect(updateDockBadge).toHaveBeenLastCalledWith(405, dockStore, {
      count: 8,
      incomplete: true,
    });

    // Excluding the big account leaves an exact count behind.
    accountsManager.setFocusFilter({
      activeAccountIds: [acc1.id],
      disableExcludedAccounts: false,
    });
    expect(updateDockBadge).toHaveBeenLastCalledWith(5, dockStore, { count: 2, incomplete: false });

    // And it clears once that account's feed comes back whole.
    accountsManager.setFocusFilter(null);
    accountsManager.handleExternalUnreadUpdate(acc2.id, 12, undefined, 6, false);
    expect(updateDockBadge).toHaveBeenLastCalledWith(17, dockStore, {
      count: 8,
      incomplete: false,
    });
  });

  it('filters new arrivals by focus alongside the unread total', () => {
    const [acc1, acc2] = accountsManager.getAccounts();

    accountsManager.handleExternalUnreadUpdate(acc1.id, 5, undefined, 2, false);
    accountsManager.handleExternalUnreadUpdate(acc2.id, 10, undefined, 3, false);
    expect(updateDockBadge).toHaveBeenLastCalledWith(15, dockStore, {
      count: 5,
      incomplete: false,
    });

    accountsManager.setFocusFilter({
      activeAccountIds: [acc1.id],
      disableExcludedAccounts: false,
    });
    expect(updateDockBadge).toHaveBeenLastCalledWith(5, dockStore, { count: 2, incomplete: false });

    accountsManager.setFocusFilter(null);
    expect(updateDockBadge).toHaveBeenLastCalledWith(15, dockStore, {
      count: 5,
      incomplete: false,
    });
  });

  it('restores everything when the filter is deactivated', () => {
    const all = accountsManager.getAccounts();

    accountsManager.setFocusFilter({
      activeAccountIds: [all[0].id],
      disableExcludedAccounts: true,
    });
    expect(accountsManager.getFocusedAccounts().length).toBe(1);

    accountsManager.setFocusFilter(null);
    expect(accountsManager.getFocusedAccounts().length).toBe(all.length);
    expect(accountsManager.getVisibleAccounts().length).toBe(all.length);
    expect(accountsManager.isExcludedByFocus(all[1].id)).toBe(false);
    expect(accountsManager.getFocusFilter()).toBeNull();
  });
});
