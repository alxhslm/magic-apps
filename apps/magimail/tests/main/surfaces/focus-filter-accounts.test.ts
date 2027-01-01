import type { AccountId } from '@magic-apps/core';
import { publishAttentionSurfaces } from '../../../src/main/surfaces/account-surfaces.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { BaseWindow } from 'electron';
import { AccountsManager } from '../../../src/main/windows/accounts-manager.js';
import { MailboxSources } from '../../../src/main/owners/mailbox/index.js';
import { makeFakeSettingsStore } from '../../helpers/fake-settings-store.js';
import { makeAccountStore } from '../../helpers/fake-accounts.js';
import { updateNativeToolbarAccounts } from '../../../src/main/native/native-toolbar.js';
import { updateDockBadge } from '../../../src/main/owners/dock/dock.js';
import type { NotificationCategory } from '../../../src/lib/constants.js';

const dockStore = {
  loadSettings: () => ({ dockBadgeMode: 'allUnread' as const }),
};
import {
  filterAccountsByFocus,
  getActiveFocusFilter,
  isAccountDisabledByFocus,
  isAccountExcludedByFocus,
  setFocusFilter,
} from '../../../src/main/owners/focus-filter/focus-filter-manager.js';
import {
  refreshAccountSurfaces,
  type AccountSurfacesContext,
  type AttentionContext,
} from '../../../src/main/surfaces/account-surfaces.js';
import { refreshWidgetCacheSnapshot } from '../../../src/main/owners/widgets/widget-cache.js';

vi.mock('../../../src/main/native/native-toolbar.js', () => ({
  attachNativeToolbar: vi.fn(),
  updateNativeToolbarAccounts: vi.fn(),
  setNativeToolbarItemEnabled: vi.fn(),
  setNativeToolbarShareUrl: vi.fn(),
  showNativeSharingPicker: vi.fn(),
}));

vi.mock('../../../src/main/owners/dock/dock.js', () => ({
  updateDockBadge: vi.fn(),
}));
vi.mock('../../../src/main/owners/widgets/widget-cache.js', () => ({
  forgetWidgetMessages: vi.fn(),
  refreshWidgetCacheSnapshot: vi.fn(),
}));
vi.mock('../../../src/main/owners/settings/settings.js', () => ({
  clearRememberedActiveAccount: vi.fn(),
  pushAccountsToSettings: vi.fn(),
  pushFocusFilterState: vi.fn(),
}));

vi.mock('../../../src/main/owners/focus-filter/focus-filter-manager.js', async () => {
  const actual = await vi.importActual<
    typeof import('../../../src/main/owners/focus-filter/focus-filter-manager.js')
  >('../../../src/main/owners/focus-filter/focus-filter-manager.js');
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
  const { makeElectronStub, makeWebContentsStub } = await import('../../native-stubs.js');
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
  let traySpy: ReturnType<typeof makeTraySpy>;

  /** The tray spy the attention publisher writes through. */
  function makeTraySpy() {
    return { updateTrayData: vi.fn() };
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
    // Assertions below reach the dock badge, tray and widget cache through this context,
    // the way main does, rather than through the manager that used to write them.
    traySpy = makeTraySpy();
    const attention: AttentionContext = {
      menuBar: {
        updateTrayData: (focused, totalUnread, state) =>
          traySpy.updateTrayData(focused, totalUnread, state),
      },
      mailboxSources: {
        getFocusedArrivals: () => mailboxes.getFocusedArrivals(),
        hasRestrictedAccounts: () => false,
        forgetAccountState: vi.fn(),
        getMailboxSource: (accountId) => mailboxes.getMailboxSource(accountId),
      },
      dockSettings: dockStore,
    };
    // An unread count moves the attention surfaces from the mailbox owner, which is where
    // main wires it; the total is summed from the store and the open window.
    mailboxes = new MailboxSources(store, settings, {
      onUnreadChanged: () => publishAttentionSurfaces(attention, store, accountsManager),
    });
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

    surfaces = {
      store,
      attention,
      navigation: {
        updateApplicationMenu: vi.fn(),
      },
    };
    accountsManager.onAccountsChanged = () => refreshAccountSurfaces(surfaces, accountsManager);
  });

  /** A cache read reporting the count, the way the Inbox source reports one. */
  const cacheCounts = (primary: number) =>
    new Map<NotificationCategory, number>([
      ['primary', primary],
      ['updates', 0],
      ['promotions', 0],
      ['social', 0],
      ['forums', 0],
    ]);

  afterEach(() => {
    mailboxes.stopMailboxSources();
    mailboxes.dispose();
    accountsManager.dispose();
  });

  it('keeps every account in the switcher, with and without a filter', () => {
    const all = accountsManager.getAccounts();
    expect(all.length).toBeGreaterThan(1);
    expect(accountsManager.getVisibleAccounts()).toEqual(all);
    expect(getActiveFocusFilter()).toBeNull();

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
    expect(isAccountExcludedByFocus(excluded.id)).toBe(true);
    expect(isAccountExcludedByFocus(included.id)).toBe(false);
    expect(isAccountDisabledByFocus(excluded.id)).toBe(false);

    accountsManager.setFocusFilter({
      activeAccountIds: [included.id],
      disableExcludedAccounts: true,
    });
    expect(isAccountDisabledByFocus(excluded.id)).toBe(true);
    expect(isAccountDisabledByFocus(included.id)).toBe(false);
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

  it('counts only focused accounts in the dock badge', () => {
    const all = accountsManager.getAccounts();
    const [acc1, acc2] = all;

    mailboxes.handleInboxCategoryCounts(acc1.id, cacheCounts(5));
    mailboxes.handleInboxCategoryCounts(acc2.id, cacheCounts(10));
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

    mailboxes.handleInboxCategoryCounts(acc2.id, cacheCounts(20));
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
    expect(refreshWidgetCacheSnapshot).toHaveBeenCalledTimes(1);
    expect(traySpy.updateTrayData).toHaveBeenCalledTimes(1);

    vi.mocked(refreshWidgetCacheSnapshot).mockClear();
    traySpy.updateTrayData.mockClear();

    accountsManager.setFocusFilter({
      activeAccountIds: [acc1.id],
      disableExcludedAccounts: false,
    });
    // Both callbacks reach the publisher, so a second report of the same change would
    // show up here as a duplicate widget cache read.
    expect(refreshWidgetCacheSnapshot).toHaveBeenCalledTimes(1);
    expect(traySpy.updateTrayData).toHaveBeenCalledTimes(1);
  });

  it('publishes once when a Focus disables the active account and forces a switch', () => {
    const [acc1, acc2] = accountsManager.getAccounts();
    accountsManager.switchAccount(acc2.id);
    vi.mocked(refreshWidgetCacheSnapshot).mockClear();
    traySpy.updateTrayData.mockClear();

    accountsManager.setFocusFilter({
      activeAccountIds: [acc1.id],
      disableExcludedAccounts: true,
    });

    expect(accountsManager.getActiveAccountId()).toBe(acc1.id);
    expect(refreshWidgetCacheSnapshot).toHaveBeenCalledTimes(1);
    expect(traySpy.updateTrayData).toHaveBeenCalledTimes(1);
  });

  it('marks the badge a floor when any focused account had its feed cut short', () => {
    const [acc1, acc2] = accountsManager.getAccounts();

    mailboxes.recordArrivalMetadata(acc1.id, 2, false);
    mailboxes.handleInboxCategoryCounts(acc1.id, cacheCounts(5));
    mailboxes.recordArrivalMetadata(acc2.id, 6, true);
    mailboxes.handleInboxCategoryCounts(acc2.id, cacheCounts(400));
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
    mailboxes.recordArrivalMetadata(acc2.id, 6, false);
    mailboxes.handleInboxCategoryCounts(acc2.id, cacheCounts(12));
    expect(updateDockBadge).toHaveBeenLastCalledWith(17, dockStore, {
      count: 8,
      incomplete: false,
    });
  });

  it('filters new arrivals by focus alongside the unread total', () => {
    const [acc1, acc2] = accountsManager.getAccounts();

    mailboxes.recordArrivalMetadata(acc1.id, 2, false);
    mailboxes.handleInboxCategoryCounts(acc1.id, cacheCounts(5));
    mailboxes.recordArrivalMetadata(acc2.id, 3, false);
    mailboxes.handleInboxCategoryCounts(acc2.id, cacheCounts(10));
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
    expect(isAccountExcludedByFocus(all[1].id)).toBe(false);
    expect(getActiveFocusFilter()).toBeNull();
  });
});
