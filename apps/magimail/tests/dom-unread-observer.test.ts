import type { AccountId } from '@magic-apps/core';
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import fs from 'node:fs';
import { BaseWindow } from 'electron';
import { AccountsManager } from '../src/accounts-manager.js';
import { MailboxSources } from '../src/mailbox/index.js';
import { AtomFeedPoller, type NotificationCategory } from '../src/atom-poller.js';
import { makeFakeSettingsStore } from './helpers/fake-settings-store.js';
import { makeAccountStore } from './helpers/fake-accounts.js';

const TEST_USER_DATA = vi.hoisted(
  () => `/tmp/magimail-dom-unread-test-${process.pid}-${Date.now()}`,
);

vi.mock('../src/native-toolbar.js', () => ({
  attachNativeToolbar: vi.fn(),
  updateNativeToolbarAccounts: vi.fn(),
  setNativeToolbarItemEnabled: vi.fn(),
  setNativeToolbarShareUrl: vi.fn(),
  showNativeSharingPicker: vi.fn(),
}));

vi.mock('../src/dock.js', () => ({
  updateDockBadge: vi.fn(),
  getCurrentBadgeCount: vi.fn().mockReturnValue(0),
}));

vi.mock('@magic-apps/core', async () => {
  const actual = await vi.importActual<typeof import('@magic-apps/core')>('@magic-apps/core');
  return {
    ...actual,
    injectGmailStyles: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock('electron', async () => {
  const { makeElectronStub } = await import('./native-stubs.js');
  const electron = makeElectronStub();
  vi.mocked(electron.app.getPath).mockReturnValue(TEST_USER_DATA);
  return electron;
});

function makeObserverSettingsStore() {
  return makeFakeSettingsStore({
    inactiveAccountSuspendMinutes: 0,
    transparentBackground: false,
    notifications: {
      primary: 'loud',
      updates: 'silent',
      social: 'badge',
      promotions: 'off',
      forums: 'off',
    },
  });
}

describe('DOM unread observation and adaptive polling', () => {
  let mainWindow: BaseWindow;
  let accountsManager: AccountsManager;
  let mailboxes: MailboxSources;
  let settingsStore: ReturnType<typeof makeObserverSettingsStore>;

  beforeEach(() => {
    settingsStore = makeObserverSettingsStore();
    const store = makeAccountStore();
    mailboxes = new MailboxSources(store, settingsStore);

    mainWindow = new BaseWindow();
    accountsManager = new AccountsManager(
      mainWindow,
      '/mock/preload.js',
      settingsStore,
      store,
      undefined,
      mailboxes,
    );
    accountsManager.bannerSettleDelayMs = 0;
    accountsManager.initialize();
  });

  afterEach(() => {
    mailboxes.stopMailboxSources();
    mailboxes.dispose();
    accountsManager.dispose();
  });

  afterAll(() => {
    try {
      fs.rmSync(TEST_USER_DATA, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error if already removed
    }
  });

  it('calculates effective unread from local cache with category filtering', () => {
    const onUnreadChanged = vi.fn();
    accountsManager.onUnreadChanged = onUnreadChanged;

    // Cache reports: primary 1, social 5, updates 2, promotions 10 (off in settings)
    const cacheCounts = new Map<NotificationCategory, number>([
      ['primary', 1],
      ['social', 5],
      ['updates', 2],
      ['promotions', 10],
      ['forums', 0],
    ]);
    accountsManager.handleCacheCategoryCounts('account_personal' as AccountId, cacheCounts);

    // Effective: Primary (1) + Social (5) + Updates (2) = 8
    // Promotions (10) is excluded because notifications.promotions is 'off'
    expect(accountsManager.getEffectiveUnreadForAccount('account_personal' as AccountId)).toBe(8);
  });

  it('accelerates AtomFeedPoller interval to 5s when window is focused', () => {
    const onPoll = vi.fn();
    const poller = new AtomFeedPoller(
      'account_personal' as AccountId,
      'persist:magimail_personal',
      60,
      120,
      onPoll,
    );

    // Baseline: 60s AC / 120s battery
    expect(poller.getEffectiveInterval()).toBe(60000);

    // When focused: 5s on AC
    poller.setFocusAndMissingCategories(true, ['updates']);
    expect(poller.getEffectiveInterval()).toBe(5000);

    // When window loses focus: reverts to 60s
    poller.setFocusAndMissingCategories(false, ['updates']);
    expect(poller.getEffectiveInterval()).toBe(60000);
  });

  it('does not prompt for missing categories or show category banner now that cache supplies category counts', () => {
    // 1. Initially no banner is shown before any scan
    expect(accountsManager.isCategoryBannerShowing()).toBe(false);

    // 2. DOM report without updates or social tabs
    accountsManager.handleDomUnreadUpdate('account_personal' as AccountId, {
      timestamp: Date.now(),
      counts: { inbox: 2 },
      presentCategories: ['inbox'],
    });

    // Banner is NOT shown because local cache supplies category counts
    expect(accountsManager.isCategoryBannerShowing()).toBe(false);
    expect(accountsManager.getMissingCategoriesForAccount('account_personal' as AccountId)).toEqual(
      [],
    );
  });

  it('manages native category banner dismissal methods safely', () => {
    expect(accountsManager.isCategoryBannerShowing()).toBe(false);
    accountsManager.dismissCategoryBanner('account_personal' as AccountId);
    expect(accountsManager.isCategoryBannerDismissed('account_personal' as AccountId)).toBe(true);
    expect(accountsManager.isCategoryBannerShowing()).toBe(false);

    // Ensure it was NOT written to settings
    expect(settingsStore.data.dismissedApiPrompts).not.toContain(
      'account_personal_category_banner',
    );
  });

  it('shows offline mail banner and prompts for Atom polling when offline cache is absent', () => {
    const onAbsent = vi.fn();
    accountsManager.onAbsentCategoriesChanged = onAbsent;

    expect(accountsManager.isCategoryBannerShowing()).toBe(false);

    accountsManager.handleOfflineCacheStatus('account_personal' as AccountId, false);

    expect(accountsManager.isCategoryBannerShowing()).toBe(true);
    expect(accountsManager.isOfflineCacheAvailable('account_personal' as AccountId)).toBe(false);
    expect(onAbsent).toHaveBeenCalledWith('account_personal', ['updates', 'social']);

    // Dismissing banner hides it
    accountsManager.dismissCategoryBanner('account_personal' as AccountId);
    expect(accountsManager.isCategoryBannerShowing()).toBe(false);

    // If cache becomes available later, status updates and banner stays hidden
    accountsManager.handleOfflineCacheStatus('account_personal' as AccountId, true);
    expect(accountsManager.isOfflineCacheAvailable('account_personal' as AccountId)).toBe(true);
    expect(accountsManager.isCategoryBannerShowing()).toBe(false);
  });

  it('hides offline mail banner when cache status transitions to true', () => {
    expect(accountsManager.isCategoryBannerShowing()).toBe(false);

    accountsManager.handleOfflineCacheStatus('account_personal' as AccountId, false);
    expect(accountsManager.isCategoryBannerShowing()).toBe(true);

    accountsManager.handleOfflineCacheStatus('account_personal' as AccountId, true);
    expect(accountsManager.isCategoryBannerShowing()).toBe(false);
  });

  it('cleans up legacy category banner keys from settings on initialize', () => {
    const legacyStore = makeFakeSettingsStore({
      dismissedApiPrompts: ['account_personal_category_banner', 'other_prompt'],
    });
    const newMgr = new AccountsManager(
      mainWindow,
      '/mock/preload.js',
      legacyStore,
      makeAccountStore(),
    );
    newMgr.initialize();

    expect(legacyStore.data.dismissedApiPrompts).toEqual(['other_prompt']);
  });

  it('identifies absent categories for Atom feed polling when category tabs are absent', () => {
    const onAbsent = vi.fn();
    accountsManager.onAbsentCategoriesChanged = onAbsent;

    // Report arrives for an account with only inbox tab (no category tabs enabled/present)
    accountsManager.handleDomUnreadUpdate('account_personal' as AccountId, {
      timestamp: Date.now(),
      counts: { inbox: 2 },
      presentCategories: ['inbox'],
    });

    // For banner UI: not missing because offline cache is available
    expect(accountsManager.getMissingCategoriesForAccount('account_personal' as AccountId)).toEqual(
      [],
    );
    expect(accountsManager.isCategoryBannerShowing()).toBe(false);

    // For Atom feed polling: updates and social are absent from the DOM, so they must be polled!
    const absent = accountsManager.getAbsentCategoriesForAccount('account_personal' as AccountId);
    expect(absent).toEqual(['updates', 'social']);
    expect(onAbsent).toHaveBeenCalledWith('account_personal', ['updates', 'social']);
  });

  it('accurately blends unread counts from Atom feeds when categories are folded', () => {
    // 1. Account has inbox unread: 2 in DOM, but social is absent
    accountsManager.handleDomUnreadUpdate('account_personal' as AccountId, {
      timestamp: Date.now(),
      counts: { inbox: 2 },
      presentCategories: ['inbox'],
    });

    // 2. Poller fetches category feed for social (via ^smartlabel_social) and reports 1 unread
    const atomCounts = new Map<NotificationCategory, number>([
      ['primary', 2],
      ['social', 1],
      ['updates', 0],
    ]);
    accountsManager.handleExternalUnreadUpdate('account_personal' as AccountId, 3, atomCounts);

    // 3. Effective unread must be 2 (DOM inbox) + 1 (Atom social) = 3!
    const effective = accountsManager.getEffectiveUnreadForAccount('account_personal' as AccountId);
    expect(effective).toBe(3);
  });

  it('holds the count steady when the user folds Categories away', () => {
    // 1. Initial state from local cache: Updates holds the account's only unread message.
    accountsManager.handleCacheCategoryCounts(
      'account_personal' as AccountId,
      new Map<NotificationCategory, number>([
        ['primary', 0],
        ['updates', 1],
        ['promotions', 0],
        ['social', 0],
        ['forums', 0],
      ]),
    );
    // Categories expanded: every category tab is present.
    accountsManager.handleDomUnreadUpdate('account_personal' as AccountId, {
      timestamp: Date.now(),
      counts: { inbox: 0, updates: 1, promotions: 0, social: 0, forums: 0 },
      presentCategories: ['inbox', 'updates', 'promotions', 'social', 'forums'],
    });
    expect(accountsManager.getEffectiveUnreadForAccount('account_personal' as AccountId)).toBe(1);

    // 2. A poll lands while the section is open. Nothing is absent from the
    //    DOM, so the poller fetches only the sub-feeds it must -- the
    //    silenced ones -- and reports no count for Updates or Social.
    accountsManager.handleExternalUnreadUpdate(
      'account_personal' as AccountId,
      1,
      new Map<NotificationCategory, number>([
        ['promotions', 0],
        ['forums', 0],
        ['primary', 1],
      ]),
    );
    expect(accountsManager.getEffectiveUnreadForAccount('account_personal' as AccountId)).toBe(1);

    // 3. The user folds Categories or navigates away. The message
    //    is still unread, so the count must not move.
    accountsManager.handleDomUnreadUpdate('account_personal' as AccountId, {
      timestamp: Date.now(),
      counts: { inbox: 0 },
      presentCategories: ['inbox'],
    });
    expect(accountsManager.getEffectiveUnreadForAccount('account_personal' as AccountId)).toBe(1);
  });

  it('prevents account-wide Atom sub-feeds from clobbering inbox cache category counts', () => {
    // 1. Local cache reports 0 unread for Social (unread email was archived)
    accountsManager.handleCacheCategoryCounts(
      'account_personal' as AccountId,
      new Map<NotificationCategory, number>([
        ['primary', 0],
        ['social', 0],
      ]),
    );
    accountsManager.handleDomUnreadUpdate('account_personal' as AccountId, {
      timestamp: Date.now(),
      counts: { inbox: 0 },
      presentCategories: ['inbox'],
    });
    expect(accountsManager.getEffectiveUnreadForAccount('account_personal' as AccountId)).toBe(0);

    // 2. Routine Atom poller sub-feed reports social: 1 (because Google's ^smartlabel_social feed
    // includes archived mail account-wide).
    accountsManager.handleExternalUnreadUpdate(
      'account_personal' as AccountId,
      1,
      new Map<NotificationCategory, number>([
        ['primary', 0],
        ['social', 1],
      ]),
    );

    // 3. Effective unread must REMAIN 0, protected by the local cache reading!
    expect(accountsManager.getEffectiveUnreadForAccount('account_personal' as AccountId)).toBe(0);
  });
});

/**
 * A count read off an open Gmail page is the best guess available: it is the
 * sidebar Gmail itself renders, and it moves the instant the mailbox does, where
 * the Atom feed's read path lags by seconds.
 *
 * These cover the cases where that guess exists but nothing on screen shows it.
 * Menu bar triage is the one that bites: it acts on a hidden window, on an account
 * that is usually not the one in front, so gating the sidebar numbers on either
 * left every count waiting for the next poll.
 */
describe('a sidebar count off screen', () => {
  let mainWindow: BaseWindow;
  let accountsManager: AccountsManager;
  let mailboxes: MailboxSources;
  const settingsStore = makeObserverSettingsStore();

  const cacheReport = (primary: number) =>
    new Map<NotificationCategory, number>([
      ['primary', primary],
      ['updates', 0],
      ['social', 0],
      ['promotions', 0],
      ['forums', 0],
    ]);

  beforeEach(() => {
    const store = makeAccountStore([
      {
        id: 'account_personal' as AccountId,
        name: 'Personal',
        partition: 'persist:magimail_personal',
        color: '#4285f4',
        unreadCount: 0,
      },
      {
        id: 'account_work' as AccountId,
        name: 'Work',
        partition: 'persist:magimail_work',
        color: '#db4437',
        unreadCount: 0,
      },
    ]);
    mailboxes = new MailboxSources(store, settingsStore);
    mainWindow = new BaseWindow();
    accountsManager = new AccountsManager(
      mainWindow,
      '/mock/preload.js',
      settingsStore,
      store,
      undefined,
      mailboxes,
    );
    accountsManager.bannerSettleDelayMs = 0;
    accountsManager.initialize();
  });

  afterEach(() => {
    mailboxes.stopMailboxSources();
    mailboxes.dispose();
    accountsManager.dispose();
  });

  it('counts a hidden window the same as one on screen', () => {
    accountsManager.handleCacheCategoryCounts('account_personal' as AccountId, cacheReport(4));
    expect(accountsManager.getEffectiveUnreadForAccount('account_personal' as AccountId)).toBe(4);
  });

  it('counts an account that is not the one in front', () => {
    accountsManager.switchAccount('account_work' as AccountId);
    accountsManager.handleCacheCategoryCounts('account_personal' as AccountId, cacheReport(2));
    expect(accountsManager.getEffectiveUnreadForAccount('account_personal' as AccountId)).toBe(2);
  });

  it('pressGmailRefreshControl executes refresh script on open view', async () => {
    // Open a view for personal account
    await accountsManager.openInAccount(
      'account_personal' as AccountId,
      'https://mail.google.com/mail/u/0/#inbox',
    );
    const view = accountsManager.getWebContentsViewForAccount('account_personal' as AccountId);
    expect(view).toBeDefined();

    await accountsManager.pressGmailRefreshControl('account_personal' as AccountId);
    expect(view?.webContents.executeJavaScript).toHaveBeenCalled();
  });
});
