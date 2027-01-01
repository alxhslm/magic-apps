import { clearAccountPartition, type AccountConfig, type AccountId } from '@magic-apps/core';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';

type Filter = { activeAccountIds: AccountId[]; disableExcludedAccounts: boolean } | null;

const focus = vi.hoisted(() => ({
  active: null as Filter,
  reload: vi.fn<(liveAccountIds: readonly AccountId[]) => void>(),
}));

vi.mock('@magic-apps/core', async () => {
  const actual = await vi.importActual<typeof import('@magic-apps/core')>('@magic-apps/core');
  return { ...actual, clearAccountPartition: vi.fn() };
});
vi.mock('../../../src/main/owners/focus-filter/focus-filter-manager.js', () => ({
  filterAccountsByFocus: <T extends { id: AccountId }>(
    accounts: readonly T[],
    filter: Filter,
  ): T[] => {
    if (!filter || filter.activeAccountIds.length === 0) return [...accounts];
    return accounts.filter((account) => filter.activeAccountIds.includes(account.id));
  },
  getActiveFocusFilter: () => focus.active,
  reloadFocusFilter: (liveAccountIds: readonly AccountId[]) => focus.reload(liveAccountIds),
}));
vi.mock('../../../src/main/owners/dock/dock.js', () => ({ updateDockBadge: vi.fn() }));
vi.mock('../../../src/main/owners/widgets/widget-cache.js', () => ({
  forgetWidgetMessages: vi.fn(),
  refreshWidgetCacheSnapshot: vi.fn(),
}));
vi.mock('../../../src/main/owners/settings/settings.js', () => ({
  clearRememberedActiveAccount: vi.fn(),
  pushAccountsToSettings: vi.fn(),
  pushFocusFilterState: vi.fn(),
}));

import { updateDockBadge } from '../../../src/main/owners/dock/dock.js';
import {
  clearRememberedActiveAccount,
  pushAccountsToSettings,
  pushFocusFilterState,
} from '../../../src/main/owners/settings/settings.js';
import {
  forgetWidgetMessages,
  refreshWidgetCacheSnapshot,
} from '../../../src/main/owners/widgets/widget-cache.js';
import {
  focusedAccounts,
  handleAccountStoreChange,
  handleFocusFilterChange,
  publishAttentionSurfaces,
  publishDockBadge,
  publishTray,
  refreshAccountSurfaces,
  type AccountSurfacesContext,
  type AttentionContext,
} from '../../../src/main/surfaces/account-surfaces.js';

const ACCOUNT_A = 'account_a' as AccountId;
const ACCOUNT_B = 'account_b' as AccountId;
const ACCOUNT_C = 'account_c' as AccountId;

function account(id: AccountId, unreadCount = 0, badgeUnreadCount = 0): AccountConfig {
  return {
    id,
    name: id,
    partition: `persist:${id}`,
    color: '#111111',
    unreadCount,
    badgeUnreadCount,
  };
}

function makeAttention(
  accounts: AccountConfig[],
  { events, restricted = false }: { events?: string[]; restricted?: boolean } = {},
) {
  const menuBar = {
    updateTrayData: vi.fn(() => events?.push('tray')),
  };
  const mailboxSources = {
    getFocusedArrivals: vi.fn(() => ({ count: 1, incomplete: false })),
    hasRestrictedAccounts: vi.fn(() => restricted),
    forgetAccountState: vi.fn(() => {
      events?.push('forgetMailbox');
    }),
    getMailboxSource: vi.fn(),
  };
  const attention: AttentionContext = {
    menuBar,
    mailboxSources,
    dockSettings: { loadSettings: () => ({ dockBadgeMode: 'allUnread' }) },
  };
  return { attention, menuBar, mailboxSources };
}

function makeContext(
  accounts: AccountConfig[],
  { events, restricted = false }: { events?: string[]; restricted?: boolean } = {},
) {
  const { attention, menuBar, mailboxSources } = makeAttention(accounts, { events, restricted });
  const navigation = {
    updateApplicationMenu: vi.fn(() => events?.push('menu')),
  };
  const context: AccountSurfacesContext = {
    store: { list: () => accounts },
    attention,
    navigation,
  };
  return { context, attention, menuBar, mailboxSources, navigation };
}

beforeEach(() => {
  vi.clearAllMocks();
  focus.active = null;
  focus.reload.mockReset();
});

describe('account surfaces in Magimail', () => {
  it('filters store accounts by the active Focus when no window exists', () => {
    const store = { list: () => [account(ACCOUNT_A), account(ACCOUNT_B)] };
    focus.active = { activeAccountIds: [ACCOUNT_B], disableExcludedAccounts: false };

    expect(focusedAccounts(store, null).map((a) => a.id)).toEqual([ACCOUNT_B]);

    const manager = { getFocusedAccounts: vi.fn(() => [account(ACCOUNT_A)]) };
    expect(focusedAccounts(store, manager).map((a) => a.id)).toEqual([ACCOUNT_A]);
  });

  it('redraws tray, widgets and dock from the focused accounts with no window', () => {
    const accounts = [account(ACCOUNT_A, 2, 2), account(ACCOUNT_B, 5, 5), account(ACCOUNT_C, 3, 1)];
    const { context, attention, mailboxSources } = makeContext(accounts, {
      restricted: true,
    });
    focus.active = { activeAccountIds: [ACCOUNT_A, ACCOUNT_C], disableExcludedAccounts: false };

    refreshAccountSurfaces(context, null);

    expect(forgetWidgetMessages).toHaveBeenCalledWith([ACCOUNT_A, ACCOUNT_B, ACCOUNT_C]);
    expect(mailboxSources.forgetAccountState).toHaveBeenCalledWith([
      ACCOUNT_A,
      ACCOUNT_B,
      ACCOUNT_C,
    ]);
    expect(focus.reload).toHaveBeenCalledWith([ACCOUNT_A, ACCOUNT_B, ACCOUNT_C]);

    expect(pushAccountsToSettings).toHaveBeenCalledWith(accounts);
    expect(attention.menuBar.updateTrayData).toHaveBeenCalledWith([accounts[0], accounts[2]], 5, {
      isRestricted: true,
    });
    expect(refreshWidgetCacheSnapshot).toHaveBeenCalledWith(
      [accounts[0], accounts[2]],
      5,
      mailboxSources,
    );
    expect(updateDockBadge).toHaveBeenCalledWith(3, context.attention.dockSettings, {
      count: 1,
      incomplete: false,
    });
  });

  it('publishes tray, widgets and dock together from one entry point', () => {
    const accounts = [account(ACCOUNT_A, 2, 2), account(ACCOUNT_B, 5, 5), account(ACCOUNT_C, 3, 1)];
    const { context, attention, mailboxSources } = makeContext(accounts, { restricted: true });
    const focused = [accounts[0], accounts[2]];
    focus.active = { activeAccountIds: [ACCOUNT_A, ACCOUNT_C], disableExcludedAccounts: false };

    publishAttentionSurfaces(attention, context.store, null);

    expect(attention.menuBar.updateTrayData).toHaveBeenCalledWith(focused, 5, {
      isRestricted: true,
    });
    expect(refreshWidgetCacheSnapshot).toHaveBeenCalledWith(focused, 5, mailboxSources);
    expect(updateDockBadge).toHaveBeenCalledWith(3, attention.dockSettings, {
      count: 1,
      incomplete: false,
    });
  });

  it('sums the focused accounts the window names', () => {
    const accounts = [account(ACCOUNT_A, 2, 2), account(ACCOUNT_B, 5, 5)];
    const { attention } = makeContext(accounts);
    const manager = { getFocusedAccounts: vi.fn(() => [accounts[1]]) };

    publishAttentionSurfaces(attention, { list: () => accounts }, manager);

    expect(attention.menuBar.updateTrayData).toHaveBeenCalledWith([accounts[1]], 5, {
      isRestricted: false,
    });
  });

  it('writes the tray alone for a tray-only publish, with no widget cache read', () => {
    const accounts = [account(ACCOUNT_A, 2, 2), account(ACCOUNT_B, 3, 4)];
    const { context, attention } = makeContext(accounts, { restricted: true });

    publishTray(attention, context.store, null, { isOffline: true });

    expect(attention.menuBar.updateTrayData).toHaveBeenCalledWith(accounts, 5, {
      isRestricted: true,
      isOffline: true,
    });
    expect(refreshWidgetCacheSnapshot).not.toHaveBeenCalled();
    expect(updateDockBadge).not.toHaveBeenCalled();
  });

  it('writes the dock badge alone for an arrival change', () => {
    const accounts = [account(ACCOUNT_A, 2, 2), account(ACCOUNT_B, 5, 5)];
    const { attention } = makeContext(accounts);

    publishDockBadge(attention, [accounts[0]], { count: 4, incomplete: true });

    expect(updateDockBadge).toHaveBeenCalledWith(2, attention.dockSettings, {
      count: 4,
      incomplete: true,
    });
    expect(attention.menuBar.updateTrayData).not.toHaveBeenCalled();
    expect(refreshWidgetCacheSnapshot).not.toHaveBeenCalled();
  });

  it('publishes the attention surfaces for an open window as well as a closed one', () => {
    const accounts = [account(ACCOUNT_A, 2, 2), account(ACCOUNT_B, 5, 5)];
    const manager = { getFocusedAccounts: vi.fn(() => [accounts[0]]) };
    const { context, attention } = makeContext(accounts);

    refreshAccountSurfaces(context, manager);

    expect(attention.menuBar.updateTrayData).toHaveBeenCalledWith([accounts[0]], 2, {
      isRestricted: false,
    });
  });

  it('clears the removed account state and prunes the Focus before redrawing surfaces', () => {
    const removed = account(ACCOUNT_B);
    const remaining = [account(ACCOUNT_A)];
    const events: string[] = [];
    focus.active = { activeAccountIds: [ACCOUNT_B], disableExcludedAccounts: false };
    focus.reload.mockImplementation((live) => {
      events.push('reload');
      expect(live).toEqual([ACCOUNT_A]);
      focus.active = null;
    });
    vi.mocked(clearAccountPartition).mockImplementation(() => {
      events.push('clear');
    });
    vi.mocked(forgetWidgetMessages).mockImplementation(() => {
      events.push('forgetWidgets');
    });
    vi.mocked(clearRememberedActiveAccount).mockImplementation(() => {
      events.push('clearActive');
    });
    vi.mocked(pushAccountsToSettings).mockImplementation(() => {
      events.push('settings');
    });
    const { context, attention, mailboxSources } = makeContext(remaining, { events });
    mailboxSources.forgetAccountState.mockImplementation(() => {
      events.push('forgetMailbox');
    });

    handleAccountStoreChange({ type: 'removed', account: removed }, context, null);

    expect(clearAccountPartition).toHaveBeenCalledWith(removed);
    expect(clearRememberedActiveAccount).toHaveBeenCalledWith(ACCOUNT_B);
    expect(forgetWidgetMessages).toHaveBeenCalledWith([ACCOUNT_A]);
    expect(mailboxSources.forgetAccountState).toHaveBeenCalledWith([ACCOUNT_A]);
    expect(events).toContain('reload');
    expect(events.indexOf('clear')).toBeLessThan(events.indexOf('forgetWidgets'));
    expect(events.indexOf('forgetWidgets')).toBeLessThan(events.indexOf('reload'));
    expect(events.indexOf('reload')).toBeLessThan(events.indexOf('tray'));
    expect(events.indexOf('reload')).toBeLessThan(events.indexOf('menu'));
    expect(events.indexOf('reload')).toBeLessThan(events.indexOf('settings'));
    expect(pushAccountsToSettings).toHaveBeenCalledWith(remaining);
    expect(attention.menuBar.updateTrayData).toHaveBeenCalledWith(remaining, 0, {
      isRestricted: false,
    });
  });

  it('clears a removed partition but leaves the window to own the switch', () => {
    const remaining = [account(ACCOUNT_A)];
    const removed = account(ACCOUNT_B);
    const manager = { getFocusedAccounts: () => remaining };
    const { context, attention, mailboxSources, navigation } = makeContext(remaining);

    handleAccountStoreChange({ type: 'removed', account: removed }, context, manager);

    expect(clearAccountPartition).toHaveBeenCalledWith(removed);
    expect(clearRememberedActiveAccount).not.toHaveBeenCalled();
    expect(focus.reload).not.toHaveBeenCalled();
    expect(navigation.updateApplicationMenu).not.toHaveBeenCalled();
    expect(pushAccountsToSettings).not.toHaveBeenCalled();
    expect(forgetWidgetMessages).not.toHaveBeenCalled();
    expect(mailboxSources.forgetAccountState).not.toHaveBeenCalled();
    expect(attention.menuBar.updateTrayData).not.toHaveBeenCalled();
    expect(updateDockBadge).not.toHaveBeenCalled();
  });

  it('updates focused surfaces when the Focus changes with the window closed', () => {
    const accounts = [account(ACCOUNT_A, 2, 2), account(ACCOUNT_B, 5, 5)];
    const { context, attention } = makeContext(accounts);
    focus.active = { activeAccountIds: [ACCOUNT_A], disableExcludedAccounts: false };

    handleFocusFilterChange(focus.active, context, null);

    expect(attention.menuBar.updateTrayData).toHaveBeenCalledWith([accounts[0]], 2, {
      isRestricted: false,
    });
    expect(pushFocusFilterState).toHaveBeenCalledTimes(1);
  });

  it('hands a Focus change to the open window instead of redrawing app surfaces', () => {
    const accounts = [account(ACCOUNT_A), account(ACCOUNT_B)];
    const manager = { setFocusFilter: vi.fn(), getFocusedAccounts: vi.fn(() => []) };
    const { context, attention } = makeContext(accounts);
    const filter = { activeAccountIds: [ACCOUNT_A], disableExcludedAccounts: true };

    handleFocusFilterChange(filter, context, manager);

    expect(manager.setFocusFilter).toHaveBeenCalledWith(filter);
    expect(attention.menuBar.updateTrayData).not.toHaveBeenCalled();
    expect(pushFocusFilterState).toHaveBeenCalledTimes(1);
  });
});

/**
 * `main.ts` cannot be imported here, so the ordering and wiring in it are held by reading
 * the source. Who may write a surface is enforced by the import boundary in eslint.config.mjs.
 */
describe('single ownership of the attention surfaces', () => {
  const source = (relPath: string) =>
    readFileSync(path.resolve(__dirname, '../../../src', relPath), 'utf8');

  it('routes an unread change in main through the attention publisher', () => {
    const main = source('main.ts');
    const handler = main.slice(
      main.indexOf('function handleUnreadChanged('),
      main.indexOf('function handleArrivalsChanged('),
    );
    // The report carries no count: the handler asks for a publish, which sums the total from
    // the store and the open window.
    expect(handler).toMatch(/publishAttention\(\)/);
    expect(handler).not.toMatch(/calculateAggregateUnread|totalUnread/);
  });

  it('keeps the mailbox owner non-null in the attention boundary', () => {
    const surfaces = source('main/surfaces/account-surfaces.ts');
    expect(surfaces).toMatch(/mailboxSources: AttentionMailboxSources;/);
    expect(surfaces).not.toMatch(/mailboxSources\?\./);
    expect(surfaces).not.toMatch(/mailboxSources: AttentionMailboxSources \| null/);
    expect(source('main.ts')).toMatch(/mailboxSources: getMailboxSources\(\)/);
  });

  it('builds the mailbox sources before the Focus read, and reports the seed after it', () => {
    const main = source('main.ts');
    const built = main.indexOf('mailboxSources = new MailboxSources(');
    const reported = main.indexOf('mailboxSources.reportArrivals()');
    // The first Focus read publishes tray, widgets and badge when a filter is stored, so
    // it has to come after the owner the surface hooks read the arrival counts from. The
    // seed report sits on the other side of that read: it writes the badge from the focused
    // total, and ahead of the read there is no filter to leave the excluded accounts out.
    const firstFocusRead = main.indexOf('startFocusFilterWatcher(');
    expect(built).toBeGreaterThan(-1);
    expect(reported).toBeGreaterThan(built);
    expect(firstFocusRead).toBeGreaterThan(built);
    expect(reported).toBeGreaterThan(firstFocusRead);
  });

  it('publishes the tray alone from failed polls and all three surfaces from a successful one', () => {
    const main = source('main.ts');
    const pollStart = main.indexOf('function handlePollResult(');
    const pollEnd = main.indexOf('async function sendTrayMessages', pollStart);
    expect(pollStart).toBeGreaterThan(-1);
    expect(pollEnd).toBeGreaterThan(pollStart);
    const poll = main.slice(pollStart, pollEnd);
    const successStart = poll.indexOf('const applied =');
    expect(successStart).toBeGreaterThan(-1);

    const failed = poll.slice(0, successStart);
    expect(failed.match(/publishTrayOnly\(/g) ?? []).toHaveLength(3);
    expect(failed).not.toMatch(/publishAttention\(/);
    const succeeded = poll.slice(successStart);
    expect(succeeded).toMatch(/publishAttention\(/);
    expect(succeeded).not.toMatch(/publishTrayOnly\(/);
  });
});
