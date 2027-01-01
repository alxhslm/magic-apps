import { ACCOUNT_COLORS, type AccountId } from '@magic-apps/core';
import { describe, it, expect, vi, beforeEach, afterEach, afterAll, type Mock } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { BaseWindow, session, shell } from 'electron';
import {
  AccountsManager,
  asThreadAction,
  clearAccountSession,
  THREAD_ACTIONS,
  TRIAGE_ACTIONS,
} from '../../../src/main/windows/accounts-manager.js';
import {
  MailboxSources,
  sweepOrphanedMailboxState,
} from '../../../src/main/owners/mailbox/index.js';
import {
  loadUnreadCounts,
  saveUnreadCounts,
  withStoredUnreadCounts,
  UnreadCountStore,
} from '../../../src/main/owners/mailbox/unread-count-store.js';
import { makeFakeSettingsStore } from '../../helpers/fake-settings-store.js';
import {
  getActiveFocusFilter,
  setFocusFilter,
} from '../../../src/main/owners/focus-filter/focus-filter-manager.js';
import { makeAccountStore } from '../../helpers/fake-accounts.js';
import { GMAIL_LOGIN_URL, type NotificationCategory } from '../../../src/lib/constants.js';
import type { ThreadActionDriver } from '../../../src/main/thread-actions/index.js';
import type { ViewStub } from '../../native-stubs.js';

// Where account-store writes accounts.json: a per-run dir, removed in afterAll.
// Hoisted because the vi.mock factory below is hoisted above the imports.
const TEST_USER_DATA = vi.hoisted(() => `/tmp/magimail-accounts-test-${process.pid}-${Date.now()}`);

// Capture log lines so the action-diagnostic tests can assert them.
const logInfo = vi.hoisted(() => vi.fn());
const logWarn = vi.hoisted(() => vi.fn());
const deliveredBanners = vi.hoisted(() => ({
  bannerNotificationId: (messageId: string) => `magimail.${messageId}`,
  trackDeliveredBanners: vi.fn(),
  withdrawDeliveredBannersForThread: vi.fn(() => []),
  reconcileDeliveredBannersWithCache: vi.fn(() => []),
  reconcileDeliveredBannersWithFeed: vi.fn(() => []),
  forgetDeliveredBanners: vi.fn(),
  sweepOrphanedDeliveredBanners: vi.fn(),
}));
vi.mock('../../../src/main/owners/delivered-banners/delivered-banners.js', () => deliveredBanners);
const hasApplicationForUrl = vi.hoisted(() => vi.fn((_url: string) => true));
/** Set by a scenario that has something to say about the view built next. */
const viewHooks = vi.hoisted(() => ({
  onViewCreated: undefined as ((view: ViewStub) => void) | undefined,
}));
vi.mock('../../../src/main/native/native-handlers.js', () => ({
  hasApplicationForUrl: (url: string) => hasApplicationForUrl(url),
}));
vi.mock('@magic-apps/core/logger', async () => {
  const actual =
    await vi.importActual<typeof import('@magic-apps/core/logger')>('@magic-apps/core/logger');
  return {
    ...actual,
    createLogger: () => ({ info: logInfo, warn: logWarn, error: vi.fn(), debug: vi.fn() }),
  };
});

// Mock native toolbar (requires native addon that isn't available in test)
vi.mock('../../../src/main/native/native-toolbar.js', () => ({
  attachNativeToolbar: vi.fn(),
  updateNativeToolbarAccounts: vi.fn(),
  setNativeToolbarItemEnabled: vi.fn(),
  setNativeToolbarShareUrl: vi.fn(),
  showNativeSharingPicker: vi.fn(),
}));

vi.mock('@magic-apps/core', async () => {
  const actual = await vi.importActual<typeof import('@magic-apps/core')>('@magic-apps/core');
  return {
    ...actual,
    injectGmailStyles: vi.fn().mockResolvedValue(undefined),
    // Link routing adopts the Mac's default browser, and a test has no opinion about which
    // one that is. Pinning it to a browser we cannot launch keeps external links on the
    // shell.openExternal path these tests assert on, whatever the machine runs.
    getDefaultBrowser: () => ({
      id: 'other',
      name: 'Firefox',
      bundleId: 'org.mozilla.firefox',
      isChromium: false,
    }),
  };
});

// Mock Electron components
vi.mock('electron', async () => {
  const { makeElectronStub, makeWebContentsStub } = await import('../../native-stubs.js');
  const electron = makeElectronStub({
    // The Gmail page the manager drives: a subject and a PDF a share can read, and
    // scripts that answer nothing, so a test supplies only the answers it asserts on.
    makeWebContents: ({ partition }) =>
      makeWebContentsStub({
        partition,
        url: 'https://mail.google.com/mail/u/0/#inbox',
        overrides: {
          executeJavaScript: vi.fn().mockResolvedValue(false),
          getTitle: vi.fn(() => 'Test Subject'),
          printToPDF: vi.fn(() => Promise.resolve(Buffer.from('%PDF-1.4 test'))),
        },
      }),
    onViewCreated: (view) => viewHooks.onViewCreated?.(view),
  });
  vi.mocked(electron.app.getPath).mockReturnValue(TEST_USER_DATA);
  vi.mocked(electron.dialog.showSaveDialog).mockResolvedValue({
    canceled: false,
    filePath: '/tmp/test.pdf',
  });
  return electron;
});

/** The last enabled state pushed for a toolbar item, or undefined if never set. */
function lastToolbarState(mock: Mock, itemId: string): boolean | undefined {
  const calls = mock.mock.calls.filter((call) => call[0] === itemId);
  return calls.length ? (calls[calls.length - 1][1] as boolean) : undefined;
}

describe('AccountsManager', () => {
  let accountsManager: AccountsManager;
  let mailboxes: MailboxSources;
  let mockWin: BaseWindow;
  let settingsStore: ReturnType<typeof makeFakeSettingsStore>;
  let store: ReturnType<typeof makeAccountStore>;
  let onUnreadChanged: Mock;

  afterAll(() => {
    fs.rmSync(TEST_USER_DATA, { recursive: true, force: true });
  });

  beforeEach(() => {
    logInfo.mockClear();
    logWarn.mockClear();
    setFocusFilter(null);
    mockWin = new BaseWindow();
    settingsStore = makeFakeSettingsStore();
    store = makeAccountStore();
    onUnreadChanged = vi.fn();
    mailboxes = new MailboxSources(store, settingsStore, {
      onUnreadChanged: (accounts, total) => onUnreadChanged(accounts, total),
    });
    accountsManager = new AccountsManager(
      mockWin,
      '/path/to/preload.js',
      settingsStore,
      store,
      undefined,
      mailboxes,
    );
    accountsManager.initialize();
  });

  afterEach(() => {
    mailboxes.stopMailboxSources();
    mailboxes.dispose();
    accountsManager.dispose();
  });

  it('initializes with default Personal account', () => {
    const accounts = accountsManager.getAccounts();
    expect(accounts.length).toBe(1);
    expect(accounts[0].name).toBe('Personal');
    expect(accountsManager.getActiveAccountId()).toBe('account_personal');
  });

  it('gives an account added without a colour the next unused one', () => {
    const existing = accountsManager.getAccounts();
    expect(existing[0].color).toBe(ACCOUNT_COLORS[0]);

    const added = accountsManager.addAccount('Work');

    expect(added.color).toBe(ACCOUNT_COLORS[1]);
  });

  it('looks up a newer verification-looking message before an older fast code', async () => {
    const source = mailboxes.getMailboxSource('account_personal' as AccountId)!;
    vi.spyOn(source, 'getLatestVerificationCode').mockResolvedValue({
      code: '111111',
      service: 'Old',
      subject: 'Old',
      from: 'Old <old@example.com>',
      messageId: 'old',
      threadId: 'old',
      accountId: 'account_personal' as AccountId,
      receivedAt: 1000,
    });
    vi.spyOn(source, 'getVerificationCodeCandidate').mockReturnValue({
      service: 'New',
      subject: 'New',
      from: 'New <new@example.com>',
      messageId: 'new',
      threadId: 'new',
      accountId: 'account_personal' as AccountId,
      receivedAt: 2000,
    });
    const lookup = vi.spyOn(source, 'lookupVerificationCode').mockResolvedValue('222222');

    const result = await mailboxes.getLatestVerificationCode();

    expect(result?.code).toBe('222222');
    expect(lookup).toHaveBeenCalledWith('new', 'new');
  });

  it('falls back to the older fast code when the newer lookup finds nothing', async () => {
    const source = mailboxes.getMailboxSource('account_personal' as AccountId)!;
    vi.spyOn(source, 'getLatestVerificationCode').mockResolvedValue({
      code: '111111',
      service: 'Old',
      subject: 'Old',
      from: 'Old <old@example.com>',
      messageId: 'old',
      threadId: 'old',
      accountId: 'account_personal' as AccountId,
      receivedAt: 1000,
    });
    vi.spyOn(source, 'getVerificationCodeCandidate').mockReturnValue({
      service: 'New',
      subject: 'New',
      from: 'New <new@example.com>',
      messageId: 'new',
      threadId: 'new',
      accountId: 'account_personal' as AccountId,
      receivedAt: 2000,
    });
    vi.spyOn(source, 'lookupVerificationCode').mockResolvedValue(null);

    const result = await mailboxes.getLatestVerificationCode();

    expect(result?.code).toBe('111111');
  });

  it('does not wake Gmail for a candidate older than the newest fast code', async () => {
    const source = mailboxes.getMailboxSource('account_personal' as AccountId)!;
    vi.spyOn(source, 'getLatestVerificationCode').mockResolvedValue({
      code: '111111',
      service: 'New',
      subject: 'New',
      from: 'New <new@example.com>',
      messageId: 'new',
      threadId: 'new',
      accountId: 'account_personal' as AccountId,
      receivedAt: 3000,
    });
    vi.spyOn(source, 'getVerificationCodeCandidate').mockReturnValue({
      service: 'Old',
      subject: 'Old',
      from: 'Old <old@example.com>',
      messageId: 'old',
      threadId: 'old',
      accountId: 'account_personal' as AccountId,
      receivedAt: 2000,
    });
    const lookup = vi.spyOn(source, 'lookupVerificationCode').mockResolvedValue('222222');

    const result = await mailboxes.getLatestVerificationCode();

    expect(result?.code).toBe('111111');
    expect(lookup).not.toHaveBeenCalled();
  });

  it('switches to the first account added when none was active', () => {
    const fresh = new AccountsManager(
      mockWin,
      '/path/to/preload.js',
      makeFakeSettingsStore(),
      makeAccountStore([]),
    );
    fresh.initialize();
    expect(fresh.getActiveAccountId()).toBeUndefined();

    const added = fresh.addAccount('Work');

    expect(fresh.getActiveAccountId()).toBe(added.id);
    const view = fresh.getActiveWebContentsView();
    expect(view).toBeDefined();
    expect(view!.webContents.loadURL).toHaveBeenCalledWith(GMAIL_LOGIN_URL);
  });

  it('flushes every account partition, not a fixed pair', () => {
    accountsManager.addAccount('Work', '#ef4444');
    const partitions = accountsManager.getAccounts().map((a) => a.partition);

    accountsManager.flushAccountSessions();

    const flushed = vi
      .mocked(session.fromPartition)
      .mock.calls.filter(([name]) => partitions.includes(name))
      .map(([name]) => name);
    expect(new Set(flushed)).toEqual(new Set(partitions));
  });

  it('calls onAccountsChanged when adding, updating, and removing accounts', () => {
    const onChanged = vi.fn();
    accountsManager.onAccountsChanged = onChanged;

    // 1. Add account
    const added = accountsManager.addAccount('Work', '#ef4444');
    expect(added.name).toBe('Work');
    expect(added.color).toBe('#ef4444');
    expect(onChanged).toHaveBeenCalledTimes(1);

    // 2. Update account config (rename & recolor)
    const updated = store.update(added.id, (account) => {
      account.name = 'Work Email';
      account.color = '#22c55e';
    });
    expect(updated).toBe(true);
    expect(onChanged).toHaveBeenCalledTimes(2);

    const accounts = accountsManager.getAccounts();
    const updatedAccount = accounts.find((a) => a.id === added.id);
    expect(updatedAccount?.name).toBe('Work Email');
    expect(updatedAccount?.color).toBe('#22c55e');

    // 3. Remove account
    const removed = accountsManager.removeAccount(added.id);
    expect(removed).toBe(true);
    expect(onChanged).toHaveBeenCalledTimes(3);
  });

  it('reads live configuration and stops following the store after dispose', () => {
    const shared = makeAccountStore();
    const first = new AccountsManager(
      mockWin,
      '/path/to/preload.js',
      makeFakeSettingsStore(),
      shared,
    );
    first.initialize();
    const changed = vi.fn();
    first.onAccountsChanged = changed;
    first.dispose();

    const second = new AccountsManager(
      new BaseWindow(),
      '/preload.js',
      makeFakeSettingsStore(),
      shared,
    );
    second.initialize();

    shared.add({
      id: 'account_work' as AccountId,
      name: 'Work',
      partition: 'persist:magimail_work',
      color: '#3b82f6',
      unreadCount: 0,
    });

    expect(changed).not.toHaveBeenCalled();
    expect(second.getAccounts().map((a) => a.id)).toEqual(['account_personal', 'account_work']);
    expect(shared.list().map((a) => a.id)).toEqual(['account_personal', 'account_work']);
  });

  it('updates and persists the profile an account opens links in', () => {
    const added = accountsManager.addAccount('Work', '#ef4444');
    store.update(added.id, (account) => {
      account.browserProfile = 'Profile 1';
    });
    const updated = accountsManager.getAccounts().find((a) => a.id === added.id);
    expect(updated?.browserProfile).toBe('Profile 1');
  });

  it("deletes a removed account's poller state itself", () => {
    const added = accountsManager.addAccount('Work', '#ef4444');
    // What the account's poller leaves behind: seen ids and unhandled arrivals.
    const stateFile = path.join(TEST_USER_DATA, 'atom-state', `${added.id}.json`);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({ seenIds: ['m1'] }));

    expect(accountsManager.removeAccount(added.id)).toBe(true);

    // Left in `atom-state/`, it is a record of seen messages for a mailbox nobody has,
    // and the call sites in main.ts are not the only way an account can go.
    expect(fs.existsSync(stateFile)).toBe(false);
  });

  it('sweeps orphaned atom-state files on startup alongside pruneOrphanPartitions', () => {
    const keepFile = path.join(TEST_USER_DATA, 'atom-state', 'account_personal.json');
    const orphanFile = path.join(TEST_USER_DATA, 'atom-state', 'account_orphaned_999.json');
    fs.mkdirSync(path.dirname(keepFile), { recursive: true });
    fs.writeFileSync(keepFile, JSON.stringify({ seenIds: ['msg-keep'] }));
    fs.writeFileSync(orphanFile, JSON.stringify({ seenIds: ['msg-orphan'] }));

    const manager = new AccountsManager(
      mockWin,
      '/path/to/preload.js',
      makeFakeSettingsStore(),
      makeAccountStore(),
    );
    manager.initialize();

    expect(fs.existsSync(keepFile)).toBe(true);
    expect(fs.existsSync(orphanFile)).toBe(false);
  });

  it('prunes orphaned atom-state files via sweepOrphanedMailboxState', () => {
    const stateDir = path.join(TEST_USER_DATA, 'atom-state');
    const keepFile = path.join(stateDir, 'acc-configured.json');
    const orphanFile = path.join(stateDir, 'acc-orphaned.json');
    const nonJsonFile = path.join(stateDir, 'not-a-state-file.txt');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(keepFile, JSON.stringify({ seenIds: ['1'] }));
    fs.writeFileSync(orphanFile, JSON.stringify({ seenIds: ['2'] }));
    fs.writeFileSync(nonJsonFile, 'ignored');

    sweepOrphanedMailboxState(['acc-configured' as AccountId]);

    expect(fs.existsSync(keepFile)).toBe(true);
    expect(fs.existsSync(orphanFile)).toBe(false);
    expect(fs.existsSync(nonJsonFile)).toBe(true);
  });

  it('prunes unconfigured accounts from unread-counts.json on removal and startup', () => {
    const added = accountsManager.addAccount('Work', '#ef4444');
    saveUnreadCounts(added.id, { total: 10, badge: 3 });
    saveUnreadCounts('orphaned_acc_123' as AccountId, { total: 5, badge: 1 });

    expect(loadUnreadCounts()[added.id]).toEqual({ total: 10, badge: 3 });
    expect(loadUnreadCounts()['orphaned_acc_123']).toEqual({ total: 5, badge: 1 });

    // Inline removal deletes the stored counts for the removed account
    accountsManager.removeAccount(added.id);
    expect(loadUnreadCounts()[added.id]).toBeUndefined();

    // Startup sweeps remaining unconfigured accounts from unread-counts.json
    withStoredUnreadCounts(accountsManager.getAccounts());
    expect(loadUnreadCounts()['orphaned_acc_123']).toBeUndefined();

    // Direct store operations
    saveUnreadCounts('test_store_1' as AccountId, { total: 3, badge: 1 });
    saveUnreadCounts('test_store_2' as AccountId, { total: 8, badge: 2 });
    UnreadCountStore.forget('test_store_1' as AccountId);
    expect(loadUnreadCounts()['test_store_1']).toBeUndefined();
    expect(loadUnreadCounts()['test_store_2']).toBeDefined();

    UnreadCountStore.sweepOrphaned(['other_acc' as AccountId]);
    expect(loadUnreadCounts()['test_store_2']).toBeUndefined();
  });

  it('updates lastActiveAccountId in settings on removal and sweeps unconfigured id on startup', () => {
    const added = accountsManager.addAccount('Work', '#ef4444');
    accountsManager.switchAccount(added.id);
    settingsStore.saveSetting('lastActiveAccountId', added.id);
    expect(settingsStore.loadSettings().lastActiveAccountId).toBe(added.id);

    accountsManager.removeAccount(added.id);
    expect(settingsStore.loadSettings().lastActiveAccountId).toBe('account_personal');

    settingsStore.saveSetting('lastActiveAccountId', 'orphaned_123');
    expect(settingsStore.loadSettings().lastActiveAccountId).toBe('orphaned_123');

    const freshManager = new AccountsManager(
      new BaseWindow(),
      '/preload.js',
      settingsStore,
      makeAccountStore(),
    );
    freshManager.initialize();
    // The stale id is cleared, not rewritten to whichever account happens to be first.
    expect(settingsStore.loadSettings().lastActiveAccountId).toBe('');
  });

  it('drops a removed account from the Focus Filter it was named by', () => {
    const added = accountsManager.addAccount('Work', '#ef4444');
    accountsManager.setFocusFilter({
      activeAccountIds: ['account_personal' as AccountId, added.id],
      disableExcludedAccounts: false,
      isFilterActive: true,
    });

    expect(accountsManager.removeAccount(added.id)).toBe(true);

    // The filter survives for the accounts that are left; `focus-filter.json` is the App
    // Intents extension's to rewrite, not this app's.
    expect(getActiveFocusFilter()?.activeAccountIds).toEqual(['account_personal']);
  });

  it('switches off a removed active account even while a route hold is open', () => {
    const work = accountsManager.addAccount('Work', '#3b82f6');
    const other = accountsManager.addAccount('Other', '#22c55e');
    accountsManager.switchAccount(other.id);
    settingsStore.saveSetting('lastActiveAccountId', other.id);
    // Another account's thread open is holding the window; its switch has not landed.
    (accountsManager as unknown as { routeHoldAccountId: AccountId | null }).routeHoldAccountId =
      work.id;

    const seen: Array<{
      active: AccountId | undefined;
      ids: AccountId[];
      remembered: string;
    }> = [];
    store.onChanged((change) => {
      if (change.type === 'removed') {
        seen.push({
          active: accountsManager.getActiveAccountId(),
          ids: store.list().map((a) => a.id),
          remembered: settingsStore.loadSettings().lastActiveAccountId,
        });
      }
    });

    expect(accountsManager.removeAccount(other.id)).toBe(true);

    expect(accountsManager.getActiveAccountId()).toBe('account_personal');
    expect(settingsStore.loadSettings().lastActiveAccountId).toBe('account_personal');
    expect(seen).toEqual([
      {
        active: 'account_personal',
        ids: ['account_personal', work.id],
        remembered: 'account_personal',
      },
    ]);
  });

  it('clears a partition session without a manager or view', async () => {
    const account = {
      id: 'account_work' as AccountId,
      name: 'Work',
      partition: 'persist:magimail_work',
      color: '#3b82f6',
      unreadCount: 0,
    };
    const fromPartition = vi.mocked(session.fromPartition);
    fromPartition.mockClear();

    await clearAccountSession(account);

    expect(fromPartition).toHaveBeenCalledWith(account.partition);
    const ses = fromPartition.mock.results[0]?.value as unknown as {
      clearStorageData: Mock;
    };
    expect(ses.clearStorageData).toHaveBeenCalledTimes(1);
  });

  it('resets the session for the account named, not the one on screen', async () => {
    const added = accountsManager.addAccount('Work', '#ef4444');
    const { session } = await import('electron');
    const fromPartition = vi.mocked(session.fromPartition);
    fromPartition.mockClear();

    // The Settings → Accounts button acts on the account selected in its list; the
    // active account is still Personal.
    await accountsManager.resetSession(added.id);

    expect(fromPartition).toHaveBeenCalledTimes(1);
    expect(fromPartition).toHaveBeenCalledWith(added.partition);
  });

  it("takes an account's unread count from its mailbox source", () => {
    // The Atom poller is the only source of unread counts; there is no
    // renderer/title-driven path, so the account record follows the source's ledger.
    const source = mailboxes.getMailboxSource('account_personal' as AccountId)!;
    vi.spyOn(source, 'getUnreadCounts').mockReturnValue({
      total: 5,
      byCategory: new Map(),
      arrivalsIncomplete: false,
      rawFullCount: 5,
      activeCount: 5,
      hasState: true,
    });

    accountsManager.switchAccount('account_personal' as AccountId);

    expect(accountsManager.getAccounts()[0].unreadCount).toBe(5);
  });

  it('announces a cache-derived count once, not on every re-read of the same cache', () => {
    // A renderer that is awake answers every cache read, and the widget snapshot
    // read calls back into this through `onUnreadChanged`. Announcing an
    // unchanged total re-entered the read, so the two calls span forever and the
    // badge was pinned to whatever the cache last said. Only a real change is news.
    // The sidebar's Inbox row is the inbox-scoped count; categories are the cache's.
    accountsManager.handleDomUnreadUpdate('account_personal' as AccountId, {
      timestamp: Date.now(),
      counts: { inbox: 3 },
      presentCategories: ['inbox'],
    });
    onUnreadChanged.mockClear();

    const cached = new Map<NotificationCategory, number>([
      ['primary', 3],
      ['updates', 2],
      ['promotions', 0],
      ['social', 0],
      ['forums', 0],
    ]);

    mailboxes.handleInboxCategoryCounts('account_personal' as AccountId, cached);
    expect(accountsManager.getAccounts()[0].unreadCount).toBe(5);
    expect(onUnreadChanged).toHaveBeenCalledTimes(1);

    mailboxes.handleInboxCategoryCounts('account_personal' as AccountId, new Map(cached));
    expect(onUnreadChanged).toHaveBeenCalledTimes(1);
  });

  it('triggers mail actions via semantic DOM execution', async () => {
    const activeView = accountsManager.getActiveWebContentsView();
    expect(activeView).toBeDefined();

    (activeView?.webContents.executeJavaScript as unknown as Mock).mockResolvedValueOnce(true);
    const result = await accountsManager.triggerMailAction('archive');
    expect(result).toBe(true);
    expect(activeView?.webContents.executeJavaScript).toHaveBeenCalled();
  });

  it('enables each reply control from what the open thread renders', async () => {
    const { setNativeToolbarItemEnabled } =
      await import('../../../src/main/native/native-toolbar.js');
    const enabled = setNativeToolbarItemEnabled as unknown as Mock;
    enabled.mockClear();

    const activeView = accountsManager.getActiveWebContentsView();
    // The reply-control scan is the only executeJavaScript call carrying the Gmail
    // labels; it serialises the map's replyAll action, which holds "Reply to all".
    // Anything else (the share permalink lookup) resolves null.
    (activeView?.webContents.executeJavaScript as unknown as Mock).mockImplementation(
      (script: string) =>
        Promise.resolve(
          script.includes('Reply to all') ? { reply: true, replyAll: false, forward: true } : null,
        ),
    );

    accountsManager.updateToolbarActionState(
      'https://mail.google.com/mail/u/0/#inbox/FMfcgzGxT123456789',
    );

    // Checked synchronously, before the scan can resolve: nothing but the scan
    // may switch reply-to-all on. The bug this covers was the thread-state pass
    // enabling it for every open thread, which each in-page navigation then
    // repeated — so asserting only the settled value would pass either way.
    expect(lastToolbarState(enabled, 'replyAll')).not.toBe(true);

    await vi.waitFor(() => {
      expect(lastToolbarState(enabled, 'reply')).toBe(true);
    });
    expect(lastToolbarState(enabled, 'replyAll')).toBe(false);
    expect(lastToolbarState(enabled, 'reply')).toBe(true);
    expect(lastToolbarState(enabled, 'forward')).toBe(true);
    // The group stays enabled because some of its members are.
    expect(lastToolbarState(enabled, 'replyGroup')).toBe(true);
  });

  it('disables every reply control on a list view', async () => {
    const { setNativeToolbarItemEnabled } =
      await import('../../../src/main/native/native-toolbar.js');
    const enabled = setNativeToolbarItemEnabled as unknown as Mock;
    enabled.mockClear();

    accountsManager.updateToolbarActionState('https://mail.google.com/mail/u/0/#inbox');

    for (const id of ['reply', 'replyAll', 'forward', 'replyGroup']) {
      expect(lastToolbarState(enabled, id)).toBe(false);
    }
  });

  /**
   * Drive a notification action to completion while the route gate polls on a
   * timer, without waiting out its five seconds of wall clock.
   */
  async function runWithClock(promise: Promise<unknown>) {
    await vi.advanceTimersByTimeAsync(6000);
    return promise;
  }

  it('routes to a notification thread in-page rather than reloading', async () => {
    const activeView = accountsManager.getActiveWebContentsView();
    expect(activeView).toBeDefined();
    const wc = activeView!.webContents;
    const run = wc.executeJavaScript as unknown as Mock;
    run.mockClear();

    // Gmail resolves the Atom feed's legacy id and rewrites the hash to its own
    // canonical form, so the id asked for stops appearing in the URL exactly
    // when the thread appears on screen. Arrival cannot be detected by the id.
    let routed = false;
    run.mockImplementation((script: string) => {
      const s = String(script);
      if (s.includes('gmail-ready')) return Promise.resolve(true);
      if (s.includes('location.hash =')) routed = true;
      return Promise.resolve(undefined);
    });
    (wc.getURL as unknown as Mock).mockImplementation(() =>
      routed
        ? 'https://mail.google.com/mail/u/0/#inbox/FMfcgzGmockThreadId00000000000001'
        : 'https://mail.google.com/mail/u/0/?pli=1#inbox',
    );
    (wc.getTitle as unknown as Mock).mockImplementation(() => (routed ? 'A Thread' : 'Inbox'));

    vi.useFakeTimers();
    await runWithClock(
      accountsManager.performThreadAction('account_personal' as AccountId, 'msg_123', 'open'),
    );
    vi.useRealTimers();

    // Loading the view itself still goes through loadURL; navigating to the
    // thread must not — that is a full reload, and it destroys an open compose.
    const loaded = (wc.loadURL as unknown as Mock).mock.calls.map(([u]) => String(u));
    expect(loaded.some((u) => u.includes('msg_123'))).toBe(false);
    const script = run.mock.calls.map(([s]) => String(s)).join('\n');
    expect(script).toContain('msg_123');
    expect(script).toContain('location.hash');
  });

  it('waits for Gmail chrome before assigning the thread hash when not yet on Gmail', async () => {
    const wc = accountsManager.getActiveWebContentsView()!.webContents;
    const run = wc.executeJavaScript as unknown as Mock;
    run.mockClear();

    (wc.once as unknown as Mock).mockImplementation((event: string, cb: () => void) => {
      if (event === 'did-stop-loading') queueMicrotask(cb);
    });

    let resolveGmailReady: (() => void) | undefined;
    let gmailReady = false;
    let routed = false;
    run.mockImplementation((script: string) => {
      const s = String(script);
      if (s.includes('gmail-ready')) {
        return new Promise<boolean>((resolve) => {
          resolveGmailReady = () => {
            gmailReady = true;
            resolve(true);
          };
        });
      }
      if (s.includes('location.hash =')) {
        // The route must not be attempted while Gmail is only loaded.
        expect(gmailReady).toBe(true);
        routed = true;
        return Promise.resolve(true);
      }
      return Promise.resolve(undefined);
    });
    (wc.getURL as unknown as Mock).mockImplementation(() => {
      if (!gmailReady) return 'https://accounts.google.com/ServiceLogin';
      return routed
        ? 'https://mail.google.com/mail/u/0/#inbox/FMfcgzGmockThreadId00000000000001'
        : 'https://mail.google.com/mail/u/0/#inbox';
    });
    (wc.getTitle as unknown as Mock).mockImplementation(() => (routed ? 'A Thread' : 'Inbox'));

    const opening = accountsManager.performThreadAction(
      'account_personal' as AccountId,
      'msg_123',
      'open',
    );
    await vi.waitFor(() => expect(resolveGmailReady).toBeTypeOf('function'));

    const beforeReady = run.mock.calls.map(([s]) => String(s));
    expect(beforeReady.some((s) => s.includes('location.hash ='))).toBe(false);

    resolveGmailReady!();
    await expect(opening).resolves.toBe(true);
    expect(logInfo).toHaveBeenCalledWith(
      expect.stringMatching(/Opened thread on account_personal in \d+ ms/),
    );
  });

  it('loads a cold-launch thread URL straight into the first view without waiting to hash-route', async () => {
    const coldManager = new AccountsManager(
      new BaseWindow(),
      '/path/to/preload.js',
      makeFakeSettingsStore(),
      makeAccountStore(),
    );
    coldManager.setInitialAccountId('account_personal' as AccountId, {
      threadId: 'msg_cold_1',
      url: 'https://mail.google.com/mail/u/0/#inbox/msg_cold_1',
    });
    coldManager.initialize();

    const wc = coldManager.getActiveWebContentsView()!.webContents;
    expect(wc.loadURL).toHaveBeenCalledWith('https://mail.google.com/mail/u/0/#inbox/msg_cold_1');

    const opened = await coldManager.performThreadAction(
      'account_personal' as AccountId,
      'msg_cold_1',
      'open',
    );
    expect(opened).toBe(true);
    expect(wc.loadURL).toHaveBeenCalledTimes(1);
    const scripts = (wc.executeJavaScript as unknown as Mock).mock.calls.map(([s]) => String(s));
    expect(scripts.some((s) => s.includes('location.hash ='))).toBe(false);
    expect(logInfo).toHaveBeenCalledWith(
      expect.stringMatching(/Opened thread on account_personal in \d+ ms \(cold launch\)/),
    );
  });

  it('clears pendingInitialThread if a different thread is opened first', async () => {
    const coldManager = new AccountsManager(
      new BaseWindow(),
      '/path/to/preload.js',
      makeFakeSettingsStore(),
      makeAccountStore(),
    );
    coldManager.setInitialAccountId('account_personal' as AccountId, {
      threadId: 'msg_cold_1',
      url: 'https://mail.google.com/mail/u/0/#inbox/msg_cold_1',
    });
    coldManager.initialize();

    const wc = coldManager.getActiveWebContentsView()!.webContents;
    (wc.executeJavaScript as unknown as Mock).mockResolvedValue(true);

    // Opening a different thread clears the pending cold-launch marker.
    await coldManager.performThreadAction('account_personal' as AccountId, 'msg_other_2', 'open');
    (wc.executeJavaScript as unknown as Mock).mockClear();
    logInfo.mockClear();

    // A later open for msg_cold_1 must route normally rather than claiming (cold launch).
    await coldManager.performThreadAction('account_personal' as AccountId, 'msg_cold_1', 'open');
    const scripts = (wc.executeJavaScript as unknown as Mock).mock.calls.map(([s]) => String(s));
    expect(scripts.some((s) => s.includes('location.hash ='))).toBe(true);
    expect(logInfo).not.toHaveBeenCalledWith(expect.stringContaining('(cold launch)'));
  });

  it('does not load initialThread when a single-account cold launch names an unknown account', async () => {
    const coldManager = new AccountsManager(
      new BaseWindow(),
      '/path/to/preload.js',
      makeFakeSettingsStore(),
      makeAccountStore(),
    );
    coldManager.setInitialAccountId('account_deleted' as AccountId, {
      threadId: 'msg_cold_1',
      url: 'https://mail.google.com/mail/u/0/#inbox/msg_cold_1',
    });
    coldManager.initialize();

    const wc = coldManager.getActiveWebContentsView()!.webContents;
    expect(wc.loadURL).not.toHaveBeenCalledWith(
      'https://mail.google.com/mail/u/0/#inbox/msg_cold_1',
    );
  });

  it('wakes a suspended account straight to the thread URL without waiting or hash routing', async () => {
    const work = accountsManager.addAccount('Work', '#3b82f6');

    const opened = await accountsManager.performThreadAction(work.id, 'msg_suspended_1', 'open');
    expect(opened).toBe(true);
    expect(accountsManager.getActiveAccountId()).toBe(work.id);

    const workWc = accountsManager.getWebContentsViewForAccount(work.id)!.webContents;
    expect(workWc.loadURL).toHaveBeenCalledWith(
      'https://mail.google.com/mail/u/0/#inbox/msg_suspended_1',
    );
    const scripts = (workWc.executeJavaScript as unknown as Mock).mock.calls.map(([s]) =>
      String(s),
    );
    expect(scripts.some((s) => s.includes('gmail-ready'))).toBe(false);
    expect(scripts.some((s) => s.includes('location.hash ='))).toBe(false);
    expect(logInfo).toHaveBeenCalledWith(
      expect.stringMatching(
        new RegExp(`Opened thread on ${work.id} in \\d+ ms \\(woken directly\\)`),
      ),
    );
  });

  it('routes an already-loaded Gmail hash view immediately even when wc.isLoading() is true', async () => {
    const wc = accountsManager.getActiveWebContentsView()!.webContents;
    const run = wc.executeJavaScript as unknown as Mock;
    run.mockClear();

    // Background sync fetches keep isLoading() true for seconds after Gmail mounts #inbox.
    // Waiting on did-stop-loading would block thread opens for 10s; it must resolve immediately.
    (wc.isLoading as unknown as Mock).mockReturnValue(true);
    (wc.getURL as unknown as Mock).mockReturnValue('https://mail.google.com/mail/u/0/?pli=1#inbox');
    run.mockResolvedValue(true);

    const opened = await accountsManager.performThreadAction(
      'account_personal' as AccountId,
      'msg_bg_load',
      'open',
    );
    expect(opened).toBe(true);

    const scripts = run.mock.calls.map(([s]) => String(s));
    expect(scripts.some((s) => s.includes('location.hash ='))).toBe(true);
    expect(scripts.some((s) => s.includes('gmail-ready'))).toBe(false);
    expect(wc.once).not.toHaveBeenCalledWith('did-stop-loading', expect.any(Function));
  });

  it('requires a non-empty hash before declaring Gmail ready for routing', async () => {
    const wc = accountsManager.getActiveWebContentsView()!.webContents;
    const run = wc.executeJavaScript as unknown as Mock;
    run.mockClear();

    let gmailReadyScript = '';
    run.mockImplementation((script: string) => {
      const s = String(script);
      if (s.includes('gmail-ready')) {
        gmailReadyScript = s;
        return Promise.resolve(true);
      }
      return Promise.resolve(true);
    });
    (wc.getURL as unknown as Mock).mockReturnValue('https://mail.google.com/mail/u/0/?pli=1');

    await accountsManager.performThreadAction(
      'account_personal' as AccountId,
      'msg_no_hash',
      'open',
    );
    expect(gmailReadyScript).toContain('location.hash.length > 1');
  });

  it('holds the opening account active until the route lands', async () => {
    const work = accountsManager.addAccount('Work', '#3b82f6');
    const wc = accountsManager.getActiveWebContentsView()!.webContents;
    const run = wc.executeJavaScript as unknown as Mock;
    run.mockClear();

    let releaseRoute: (() => void) | undefined;
    let routed = false;
    run.mockImplementation((script: string) => {
      const s = String(script);
      if (s.includes('location.hash =')) {
        return new Promise<boolean>((resolve) => {
          releaseRoute = () => {
            routed = true;
            resolve(true);
          };
        });
      }
      return Promise.resolve(undefined);
    });
    (wc.getURL as unknown as Mock).mockImplementation(() =>
      routed
        ? 'https://mail.google.com/mail/u/0/#inbox/FMfcgzGmockThreadId00000000000001'
        : 'https://mail.google.com/mail/u/0/#inbox',
    );
    (wc.getTitle as unknown as Mock).mockImplementation(() => (routed ? 'A Thread' : 'Inbox'));

    const opening = accountsManager.performThreadAction(
      'account_personal' as AccountId,
      'msg_123',
      'open',
    );
    await vi.waitFor(() => expect(releaseRoute).toBeTypeOf('function'));

    accountsManager.switchAccount(work.id);
    expect(accountsManager.getActiveAccountId()).toBe('account_personal');

    releaseRoute!();
    await expect(opening).resolves.toBe(true);

    // The switch asked for during the route runs once the route has landed.
    expect(accountsManager.getActiveAccountId()).toBe(work.id);
  });

  it('delegates triage actions directly to the mailbox source without DOM routing', async () => {
    const source = mailboxes.getMailboxSource('account_personal' as AccountId);
    expect(source).toBeDefined();
    const triageSpy = vi.spyOn(source!, 'triageThread').mockResolvedValue(true);

    const wc = accountsManager.getActiveWebContentsView()!.webContents;
    const run = wc.executeJavaScript as unknown as Mock;
    run.mockClear();

    const result = await accountsManager.performThreadAction(
      'account_personal' as AccountId,
      'msg_123',
      'archive',
    );
    expect(result).toBe(true);
    expect(triageSpy).toHaveBeenCalledWith('msg_123', 'archive');

    const scripts = run.mock.calls.map(([s]) => String(s));
    expect(scripts.some((s) => s.includes('location.hash ='))).toBe(false);
    expect(scripts.some((s) => s.includes('act='))).toBe(false);
  });

  it('never shows or focuses the window for an action button', async () => {
    const wc = accountsManager.getActiveWebContentsView()!.webContents;
    let routed = false;
    (wc.executeJavaScript as unknown as Mock).mockImplementation((script: string) => {
      if (String(script).includes('location.hash =')) routed = true;
      return Promise.resolve(undefined);
    });
    (wc.getURL as unknown as Mock).mockImplementation(() =>
      routed
        ? 'https://mail.google.com/mail/u/0/#inbox/FMfcgzGmockThreadId00000000000001'
        : 'https://mail.google.com/mail/u/0/?pli=1#inbox',
    );
    (wc.getTitle as unknown as Mock).mockImplementation(() => (routed ? 'A Thread' : 'Inbox'));

    const show = mockWin.show as unknown as Mock;
    const focus = mockWin.focus as unknown as Mock;

    for (const action of ['archive', 'trash', 'markRead', 'markUnread'] as const) {
      routed = false;
      show.mockClear();
      focus.mockClear();

      vi.useFakeTimers();
      await runWithClock(
        accountsManager.performThreadAction('account_personal' as AccountId, 'msg_123', action),
      );
      vi.useRealTimers();

      // Triage fired at a banner must not pull the user out of whatever they
      // were doing — that is the whole point of doing it in the background.
      expect(show).not.toHaveBeenCalled();
      expect(focus).not.toHaveBeenCalled();
    }

    // Opening one is a request to look at the thread, so it may come forward.
    routed = false;
    show.mockClear();
    vi.useFakeTimers();
    await runWithClock(
      accountsManager.performThreadAction('account_personal' as AccountId, 'msg_123', 'open'),
    );
    vi.useRealTimers();
    expect(show).toHaveBeenCalled();
  });

  it('delegates markUnread and markRead directly to mailbox source', async () => {
    const source = mailboxes.getMailboxSource('account_personal' as AccountId);
    expect(source).toBeDefined();
    const triageSpy = vi.spyOn(source!, 'triageThread').mockResolvedValue(true);

    let result = await accountsManager.performThreadAction(
      'account_personal' as AccountId,
      'msg_123',
      'markUnread',
    );
    expect(result).toBe(true);
    expect(triageSpy).toHaveBeenCalledWith('msg_123', 'markUnread');

    result = await accountsManager.performThreadAction(
      'account_personal' as AccountId,
      'msg_123',
      'markRead',
    );
    expect(result).toBe(true);
    expect(triageSpy).toHaveBeenCalledWith('msg_123', 'markRead');
  });

  it('wakes a sleeping account, loads Gmail, and runs action in background', async () => {
    const work = accountsManager.addAccount('Work', '#3b82f6');
    const show = mockWin.show as unknown as Mock;
    const focus = mockWin.focus as unknown as Mock;
    show.mockClear();
    focus.mockClear();

    const actionPromise = (async () => {
      return accountsManager.performThreadAction(work.id, 'msg_work_99', 'archive');
    })();

    const children = (
      mockWin.contentView as unknown as {
        children: Array<{
          webContents: { executeJavaScript: Mock; loadURL: Mock; getURL: Mock; getTitle: Mock };
        }>;
      }
    ).children;
    const workView = children[children.length - 1];
    expect(workView).toBeDefined();
    const workWc = workView.webContents;

    let routed = false;
    (workWc.executeJavaScript as unknown as Mock).mockImplementation((script: string) => {
      if (String(script).includes('[role="main"]')) return Promise.resolve(true);
      if (String(script).includes('location.hash =')) {
        routed = true;
        return Promise.resolve(true);
      }
      return Promise.resolve(true);
    });
    (workWc.getURL as unknown as Mock).mockImplementation(() =>
      routed
        ? 'https://mail.google.com/mail/u/1/#inbox/FMfcgzQhWork99'
        : 'https://mail.google.com/mail/u/1/#inbox',
    );
    (workWc.getTitle as unknown as Mock).mockImplementation(() =>
      routed ? 'Work Thread' : 'Inbox',
    );

    vi.useFakeTimers();
    await runWithClock(actionPromise);
    vi.useRealTimers();

    expect(workWc.loadURL).toHaveBeenCalledWith(
      'https://accounts.google.com/ServiceLogin?service=mail&continue=https://mail.google.com/mail/',
    );
    expect(show).not.toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();
    expect(accountsManager.getActiveAccountId()).toBe('account_personal');
  });

  it('skips routing when open or markRead is invoked on an already-open thread', async () => {
    const activeView = accountsManager.getActiveWebContentsView();
    const wc = activeView!.webContents;
    const run = wc.executeJavaScript as unknown as Mock;
    run.mockClear();
    (wc.getURL as unknown as Mock).mockReturnValue(
      'https://mail.google.com/mail/u/0/#inbox/msg_already_there',
    );

    await accountsManager.performThreadAction(
      'account_personal' as AccountId,
      'msg_already_there',
      'open',
    );
    const openScripts = run.mock.calls.map(([s]) => String(s));
    // Opening may scan toolbar reply controls on switchAccount, but must not route the thread
    expect(openScripts.some((s) => s.includes('location.hash ='))).toBe(false);

    run.mockClear();
    await accountsManager.performThreadAction(
      'account_personal' as AccountId,
      'msg_already_there',
      'markRead',
    );
    // A successful action may press the refresh control; it must not route the thread.
    const triageScripts = run.mock.calls.map(([s]) => String(s));
    expect(triageScripts.some((s) => s.includes('location.hash ='))).toBe(false);
    expect(triageScripts.some((s) => s.includes('__magimailPrevHash'))).toBe(false);
  });

  it('refuses to route away when in-page editor or dialog guard rejects', async () => {
    const activeView = accountsManager.getActiveWebContentsView();
    const wc = activeView!.webContents;
    const run = wc.executeJavaScript as unknown as Mock;
    run.mockClear();
    (wc.getURL as unknown as Mock).mockReturnValue('https://mail.google.com/mail/u/0/#inbox');
    (wc.getTitle as unknown as Mock).mockReturnValue('Inbox');

    run.mockImplementation((script: string) => {
      const s = String(script);
      if (s.includes('data-legacy-thread-id')) return Promise.resolve(false);
      if (s.includes('window.__magimailPrevHash')) return Promise.resolve(false);
      return Promise.resolve(true);
    });

    vi.useFakeTimers();
    await runWithClock(
      accountsManager.performThreadAction('account_personal' as AccountId, 'msg_456', 'archive'),
    );
    vi.useRealTimers();

    const scripts = run.mock.calls.map(([s]) => String(s));
    expect(scripts.some((s) => s.includes('act='))).toBe(false);
  });

  it('never reaches for Gmail act numbers that are not read controls', async () => {
    const activeView = accountsManager.getActiveWebContentsView();
    const run = activeView?.webContents.executeJavaScript as unknown as Mock;
    run.mockClear();

    accountsManager.toggleReadState();
    await accountsManager.triggerMailAction('markRead');
    await accountsManager.triggerMailAction('markUnread');

    // Selectors are JSON-escaped into the injected script, so match either form.
    const script = run.mock.calls.map(([s]) => String(s)).join('\n');
    const act = (n: number) => new RegExp(`act=\\\\?"${n}\\\\?"`);
    // act 9 is Report spam and act 8 is Move to Inbox; the read controls are 1 and 2.
    expect(script).not.toMatch(act(9));
    expect(script).not.toMatch(act(8));
    expect(script).toMatch(act(1));
    expect(script).toMatch(act(2));
  });

  it('accurately identifies thread URLs versus list URLs', () => {
    expect(
      accountsManager.isThreadUrl('https://mail.google.com/mail/u/0/#inbox/FMfcgzGxT123456789'),
    ).toBe(true);
    expect(
      accountsManager.isThreadUrl('https://mail.google.com/mail/u/0/#all/18d8e3b52a123456'),
    ).toBe(true);
    expect(
      accountsManager.isThreadUrl(
        'https://mail.google.com/mail/u/0/#inbox/thread-f:1876779786492597973',
      ),
    ).toBe(true);
    expect(
      accountsManager.isThreadUrl(
        'https://mail.google.com/mail/u/0/#search/meeting/FMfcgzGxT123456789',
      ),
    ).toBe(true);
    expect(
      accountsManager.isThreadUrl(
        'https://mail.google.com/mail/u/0/#label/projects/FMfcgzGxT123456789',
      ),
    ).toBe(true);

    expect(accountsManager.isThreadUrl('https://mail.google.com/mail/u/0/#inbox')).toBe(false);
    expect(accountsManager.isThreadUrl('https://mail.google.com/mail/u/0/#starred')).toBe(false);
    expect(accountsManager.isThreadUrl('https://mail.google.com/mail/u/0/#all')).toBe(false);
    expect(accountsManager.isThreadUrl('https://mail.google.com/mail/u/0/#label/work')).toBe(false);
  });

  it('updates toolbar action state and notifies thread state listeners', async () => {
    const onThreadStateChanged = vi.fn();
    accountsManager.onThreadStateChanged = onThreadStateChanged;

    const { setNativeToolbarItemEnabled, setNativeToolbarShareUrl } =
      await import('../../../src/main/native/native-toolbar.js');

    await accountsManager.updateToolbarActionState('https://mail.google.com/mail/u/0/#inbox');
    expect(setNativeToolbarItemEnabled).toHaveBeenCalledWith('print', false);
    expect(setNativeToolbarItemEnabled).toHaveBeenCalledWith('share', false);
    expect(onThreadStateChanged).toHaveBeenCalledWith(false);
    // The native share picker reads its items synchronously, so a list view has
    // to clear the link rather than leave the last thread's behind.
    expect(setNativeToolbarShareUrl).toHaveBeenCalledWith('');

    const threadUrl = 'https://mail.google.com/mail/u/0/#inbox/FMfcgzGxT123456789';
    await accountsManager.updateToolbarActionState(threadUrl);
    expect(setNativeToolbarItemEnabled).toHaveBeenCalledWith('print', true);
    expect(setNativeToolbarItemEnabled).toHaveBeenCalledWith('share', true);
    expect(onThreadStateChanged).toHaveBeenCalledWith(true);
    expect(setNativeToolbarShareUrl).toHaveBeenCalledWith(threadUrl);
  });

  it('does not disable toolbar actions if a late fragment-less navigation arrives while viewing a thread', async () => {
    const { setNativeToolbarItemEnabled } =
      await import('../../../src/main/native/native-toolbar.js');
    const enabled = setNativeToolbarItemEnabled as unknown as Mock;
    enabled.mockClear();

    const activeView = accountsManager.getActiveWebContentsView();
    const threadUrl = 'https://mail.google.com/mail/u/0/#inbox/FMfcgzGxT123456789';
    (activeView?.webContents.getURL as unknown as Mock).mockReturnValue(threadUrl);

    // Initial state: thread is open
    accountsManager.updateToolbarActionState(threadUrl);
    expect(enabled).toHaveBeenCalledWith('print', true);
    expect(enabled).toHaveBeenCalledWith('share', true);

    enabled.mockClear();

    // A document-level HTTP navigation event (did-navigate) arrives with a URL without fragment
    accountsManager.updateToolbarActionState('https://mail.google.com/mail/u/0/');

    // Toolbar actions must remain enabled because active view is still on a thread
    expect(enabled).not.toHaveBeenCalledWith('print', false);
    expect(enabled).not.toHaveBeenCalledWith('share', false);
    expect(enabled).toHaveBeenCalledWith('print', true);
    expect(enabled).toHaveBeenCalledWith('share', true);
  });

  it('prompts user when copying link without an open thread, copies URL when thread is open', async () => {
    const { dialog, clipboard } = await import('electron');
    const activeView = accountsManager.getActiveWebContentsView();

    // Case 1: In list view
    (activeView?.webContents.getURL as unknown as Mock).mockReturnValue(
      'https://mail.google.com/mail/u/0/#inbox',
    );
    (activeView?.webContents.executeJavaScript as unknown as Mock).mockResolvedValue(false);
    await accountsManager.copyActiveThreadLink();
    expect(dialog.showMessageBox).toHaveBeenCalled();
    expect(clipboard.writeText).not.toHaveBeenCalled();

    // Case 2: In thread view
    vi.clearAllMocks();
    (activeView?.webContents.getURL as unknown as Mock).mockReturnValue(
      'https://mail.google.com/mail/u/0/#inbox/FMfcgzGxT123456789',
    );
    await accountsManager.copyActiveThreadLink();
    expect(clipboard.writeText).toHaveBeenCalledWith(
      'https://mail.google.com/mail/u/0/#inbox/FMfcgzGxT123456789',
    );
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
  });

  it('invokes native sharing picker when thread is open, prompts dialog when on list view', async () => {
    const { dialog } = await import('electron');
    const { showNativeSharingPicker } = await import('../../../src/main/native/native-toolbar.js');
    const activeView = accountsManager.getActiveWebContentsView();

    // Case 1: In list view
    (activeView?.webContents.getURL as unknown as Mock).mockReturnValue(
      'https://mail.google.com/mail/u/0/#inbox',
    );
    (activeView?.webContents.executeJavaScript as unknown as Mock).mockResolvedValue(false);
    await accountsManager.shareActiveThreadLink();
    expect(dialog.showMessageBox).toHaveBeenCalled();
    expect(showNativeSharingPicker).not.toHaveBeenCalled();

    // Case 2: In thread view
    vi.clearAllMocks();
    (activeView?.webContents.getURL as unknown as Mock).mockReturnValue(
      'https://mail.google.com/mail/u/0/#inbox/FMfcgzGxT123456789',
    );
    await accountsManager.shareActiveThreadLink();
    expect(showNativeSharingPicker).toHaveBeenCalledWith(mockWin, [
      'https://mail.google.com/mail/u/0/#inbox/FMfcgzGxT123456789',
    ]);
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
  });

  it('exports active thread to PDF using save dialog without opening print dialog', async () => {
    const { dialog } = await import('electron');
    const activeView = accountsManager.getActiveWebContentsView();

    // Case 1: In list view -> prompt dialog
    (activeView?.webContents.getURL as unknown as Mock).mockReturnValue(
      'https://mail.google.com/mail/u/0/#inbox',
    );
    (activeView?.webContents.executeJavaScript as unknown as Mock).mockResolvedValue(false);
    await accountsManager.exportActiveThreadToPdf();
    expect(dialog.showMessageBox).toHaveBeenCalled();
    expect(dialog.showSaveDialog).not.toHaveBeenCalled();
    expect(activeView?.webContents.printToPDF).not.toHaveBeenCalled();

    // Case 2: In thread view -> showSaveDialog, printToPDF
    vi.clearAllMocks();
    (activeView?.webContents.getURL as unknown as Mock).mockReturnValue(
      'https://mail.google.com/mail/u/0/#inbox/FMfcgzGxT123456789',
    );
    (activeView?.webContents.executeJavaScript as unknown as Mock).mockResolvedValue(
      'Project Update',
    );
    await accountsManager.exportActiveThreadToPdf();
    expect(dialog.showSaveDialog).toHaveBeenCalled();
    expect(activeView?.webContents.printToPDF).toHaveBeenCalledWith({ printBackground: true });
    expect(activeView?.webContents.print).not.toHaveBeenCalled();
  });

  it('shares active thread as PDF via native sharing picker', async () => {
    const { dialog } = await import('electron');
    const { showNativeSharingPicker } = await import('../../../src/main/native/native-toolbar.js');
    const activeView = accountsManager.getActiveWebContentsView();

    // Case 1: In list view -> prompt dialog
    (activeView?.webContents.getURL as unknown as Mock).mockReturnValue(
      'https://mail.google.com/mail/u/0/#inbox',
    );
    (activeView?.webContents.executeJavaScript as unknown as Mock).mockResolvedValue(false);
    await accountsManager.shareActiveThreadAsPdf();
    expect(dialog.showMessageBox).toHaveBeenCalled();
    expect(showNativeSharingPicker).not.toHaveBeenCalled();

    // Case 2: In thread view -> printToPDF and native sharing
    vi.clearAllMocks();
    (activeView?.webContents.getURL as unknown as Mock).mockReturnValue(
      'https://mail.google.com/mail/u/0/#inbox/FMfcgzGxT123456789',
    );
    (activeView?.webContents.executeJavaScript as unknown as Mock).mockResolvedValue('Invoice');
    await accountsManager.shareActiveThreadAsPdf();
    expect(activeView?.webContents.printToPDF).toHaveBeenCalledWith({ printBackground: true });
    expect(showNativeSharingPicker).toHaveBeenCalled();
    expect(activeView?.webContents.print).not.toHaveBeenCalled();
  });

  it('prints active view directly using webContents.print when thread is open', async () => {
    const { dialog } = await import('electron');
    const activeView = accountsManager.getActiveWebContentsView();

    // Case 1: In list view -> prompt dialog
    (activeView?.webContents.getURL as unknown as Mock).mockReturnValue(
      'https://mail.google.com/mail/u/0/#inbox',
    );
    (activeView?.webContents.executeJavaScript as unknown as Mock).mockResolvedValue(false);
    await accountsManager.printActiveView();
    expect(dialog.showMessageBox).toHaveBeenCalled();
    expect(activeView?.webContents.print).not.toHaveBeenCalled();

    // Case 2: In thread view -> calls print directly
    vi.clearAllMocks();
    (activeView?.webContents.getURL as unknown as Mock).mockReturnValue(
      'https://mail.google.com/mail/u/0/#inbox/FMfcgzGxT123456789',
    );
    await accountsManager.printActiveView();
    expect(activeView?.webContents.print).toHaveBeenCalledWith(
      {
        silent: false,
        printBackground: true,
      },
      expect.any(Function),
    );
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
  });

  it('navigates history back and forward for active webContents', () => {
    const activeView = accountsManager.getActiveWebContentsView();
    expect(activeView).toBeDefined();

    (activeView?.webContents.getURL as unknown as Mock).mockReturnValue(
      'https://mail.google.com/mail/u/0/#inbox',
    );
    (activeView!.webContents.navigationHistory.canGoBack as unknown as Mock).mockReturnValue(true);
    expect(accountsManager.canGoBack()).toBe(true);
    expect(accountsManager.goBack()).toBe(true);
    expect(activeView!.webContents.navigationHistory.goBack).toHaveBeenCalledTimes(1);

    (activeView!.webContents.navigationHistory.canGoBack as unknown as Mock).mockReturnValue(false);
    expect(accountsManager.canGoBack()).toBe(false);
    expect(accountsManager.goBack()).toBe(false);

    (activeView!.webContents.navigationHistory.canGoForward as unknown as Mock).mockReturnValue(
      true,
    );
    expect(accountsManager.canGoForward()).toBe(true);
    expect(accountsManager.goForward()).toBe(true);
    expect(activeView!.webContents.navigationHistory.goForward).toHaveBeenCalledTimes(1);

    (activeView!.webContents.navigationHistory.canGoForward as unknown as Mock).mockReturnValue(
      false,
    );
    expect(accountsManager.canGoForward()).toBe(false);
    expect(accountsManager.goForward()).toBe(false);
  });

  it('navigates back to list view when viewing a thread with no history entry', () => {
    const activeView = accountsManager.getActiveWebContentsView();
    expect(activeView).toBeDefined();

    (activeView?.webContents.getURL as unknown as Mock).mockReturnValue(
      'https://mail.google.com/mail/u/0/#inbox/FMfcgzGxT123456789',
    );
    (activeView!.webContents.navigationHistory.canGoBack as unknown as Mock).mockReturnValue(false);

    expect(accountsManager.canGoBack()).toBe(true);
    expect(accountsManager.goBack()).toBe(true);
    const script = (activeView!.webContents.executeJavaScript as unknown as Mock).mock.calls.at(
      -1,
    )![0] as string;
    expect(script).toContain('findAction(document');
    // The list keeps its own scroll position; the only defence needed is that the
    // row Gmail re-focuses on the way back cannot scroll the list into view.
    expect(script).toContain('preventScroll: true');
    expect(script).not.toContain('scrollIntoView');
    expect(script).not.toContain('scrollTop');
  });

  it('updates account auth requirement and notifies listeners', () => {
    const onChanged = vi.fn();
    accountsManager.onAccountsChanged = onChanged;

    // Initial state: needsAuth is undefined or false
    expect(accountsManager.getAccounts()[0].needsAuth).toBeFalsy();

    // Set auth required to true
    mailboxes.setAccountAuthRequired('account_personal' as AccountId, true);
    expect(accountsManager.getAccounts()[0].needsAuth).toBe(true);
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(onUnreadChanged).toHaveBeenCalledTimes(1);

    // Setting same state does not trigger redundant notifications
    mailboxes.setAccountAuthRequired('account_personal' as AccountId, true);
    expect(onChanged).toHaveBeenCalledTimes(1);

    // Clear auth required
    mailboxes.setAccountAuthRequired('account_personal' as AccountId, false);
    expect(accountsManager.getAccounts()[0].needsAuth).toBe(false);
    expect(onChanged).toHaveBeenCalledTimes(2);
  });

  it('renders the offline page only for a main-frame network failure', () => {
    const activeView = accountsManager.getActiveWebContentsView();
    const loadURL = activeView?.webContents.loadURL as unknown as Mock;
    const listeners = (activeView?.webContents.on as unknown as Mock).mock.calls.filter(
      (call) => call[0] === 'did-fail-load',
    );
    // The handler registered last belongs to this test's manager.
    const didFailLoad = listeners[listeners.length - 1][1] as (...args: unknown[]) => void;
    const target = 'https://mail.google.com/mail/u/0/';
    loadURL.mockClear();

    // ERR_ABORTED is Chromium cancelling a navigation that was replaced -- it
    // fires on every ordinary in-app redirect and means nothing is wrong.
    didFailLoad({}, -3, 'ERR_ABORTED', target, true);
    expect(loadURL).not.toHaveBeenCalled();

    // A subframe that failed is Gmail's own business; replacing the whole view
    // would throw away a working mailbox over one dead iframe.
    didFailLoad({}, -106, 'ERR_INTERNET_DISCONNECTED', target, false);
    expect(loadURL).not.toHaveBeenCalled();

    didFailLoad({}, -106, 'ERR_INTERNET_DISCONNECTED', target, true);
    const rendered = loadURL.mock.calls[0][0] as string;
    expect(rendered.startsWith('data:text/html')).toBe(true);
    expect(decodeURIComponent(rendered)).toContain("You're offline");

    // The page it replaced is what reconnecting goes back to -- not the Gmail
    // root, which would drop whatever thread was open.
    loadURL.mockClear();
    accountsManager.handleNetworkStatusChange(true);
    expect(loadURL).toHaveBeenCalledWith(target);
  });

  it('handles network reconnect and reloads the failed URL once', () => {
    const activeView = accountsManager.getActiveWebContentsView();
    expect(activeView).toBeDefined();
    const loadURL = activeView?.webContents.loadURL as unknown as Mock;
    const listeners = (activeView?.webContents.on as unknown as Mock).mock.calls.filter(
      (call) => call[0] === 'did-fail-load',
    );
    const didFailLoad = listeners[listeners.length - 1][1] as (...args: unknown[]) => void;
    const target = 'https://mail.google.com/mail/u/0/#inbox';

    didFailLoad({}, -106, 'ERR_INTERNET_DISCONNECTED', target, true);
    loadURL.mockClear();

    // Offline event should not reload
    accountsManager.handleNetworkStatusChange(false);
    expect(loadURL).not.toHaveBeenCalled();

    // Online event reloads the failed URL and forgets it
    accountsManager.handleNetworkStatusChange(true);
    expect(loadURL).toHaveBeenCalledWith(target);

    // A second reconnect does not reload again
    loadURL.mockClear();
    accountsManager.handleNetworkStatusChange(true);
    expect(loadURL).not.toHaveBeenCalled();
  });
});

describe('the verdict performThreadAction reports', () => {
  /**
   * `routeAcrossWindow` reads this verdict to decide whether the window it built for a triage
   * action actually served it, so the manager has to pass the driver's answer out.
   */
  const createdMailboxes: MailboxSources[] = [];

  afterEach(() => {
    for (const mailboxes of createdMailboxes.splice(0)) {
      mailboxes.stopMailboxSources();
      mailboxes.dispose();
    }
  });

  function withDriver(landed: boolean): { manager: AccountsManager; perform: Mock } {
    const perform = vi.fn().mockResolvedValue(landed);
    const settings = makeFakeSettingsStore();
    const store = makeAccountStore();
    const mailboxes = new MailboxSources(store, settings, {
      threadActionDriver: { perform } as unknown as ThreadActionDriver,
    });
    createdMailboxes.push(mailboxes);
    const manager = new AccountsManager(
      new BaseWindow(),
      '/path/to/preload.js',
      settings,
      store,
      undefined,
      mailboxes,
    );
    manager.initialize();
    return { manager, perform };
  }

  it('reports triage that landed', async () => {
    const { manager, perform } = withDriver(true);

    await expect(
      manager.performThreadAction('account_personal' as AccountId, 'msg_1', 'archive'),
    ).resolves.toBe(true);
    expect(perform).toHaveBeenCalledWith(undefined, 'account_personal', 'msg_1', 'archive');
  });

  it('reports triage that did not', async () => {
    const { manager } = withDriver(false);

    await expect(
      manager.performThreadAction('account_personal' as AccountId, 'msg_1', 'archive'),
    ).resolves.toBe(false);
  });

  it('reports an unknown account as not landed', async () => {
    const { manager, perform } = withDriver(true);

    await expect(
      manager.performThreadAction('no_such_account' as AccountId, 'msg_1', 'archive'),
    ).resolves.toBe(false);
    expect(perform).not.toHaveBeenCalled();
  });
});

/** Fire a window event the manager subscribed to through `mainWindow.on`. */
function emitWindowEvent(event: 'hide' | 'show'): void {
  (BaseWindow as unknown as { __handlers?: Map<string, () => void> }).__handlers?.get(event)?.();
}

describe('action diagnostics', () => {
  let manager: AccountsManager;

  beforeEach(() => {
    viewHooks.onViewCreated = undefined;
    manager = new AccountsManager(
      new BaseWindow(),
      '/path/to/preload.js',
      makeFakeSettingsStore(),
      makeAccountStore(),
    );
    manager.initialize();
  });

  it('warns when a mailbox action finds no control', async () => {
    logWarn.mockClear();
    const wc = manager.getActiveWebContentsView()!.webContents;
    (wc.executeJavaScript as unknown as Mock).mockResolvedValueOnce(false);

    const ok = await manager.triggerMailAction('archive');

    expect(ok).toBe(false);
    expect(logWarn).toHaveBeenCalledWith(
      expect.stringContaining('No archive control in account_personal'),
    );
  });

  it('wakes a suspended account to toggle read state', async () => {
    const prevWc = manager.getActiveWebContentsView()!.webContents;
    (prevWc.getURL as unknown as Mock).mockReturnValue('https://mail.google.com/mail/u/0/#inbox');
    manager.suspendAllAccounts();

    viewHooks.onViewCreated = (view) => {
      (view.webContents.executeJavaScript as unknown as Mock).mockResolvedValue(true);
    };

    manager.toggleReadState();

    // The suspended active account is rebuilt and pointed back at where it was,
    // rather than the toggle being dropped for want of a view.
    await vi.waitFor(() => {
      const wokenWc = manager.getWebContentsViewForAccount(
        'account_personal' as AccountId,
      )!.webContents;
      expect(wokenWc.loadURL).toHaveBeenCalledWith('https://mail.google.com/mail/u/0/#inbox');
      expect(wokenWc.executeJavaScript).toHaveBeenCalledWith(
        expect.stringMatching(/act=\\?"2\\?"/),
      );
    });
  });

  it('wakes a suspended account to focus search', async () => {
    const prevWc = manager.getActiveWebContentsView()!.webContents;
    (prevWc.getURL as unknown as Mock).mockReturnValue('https://mail.google.com/mail/u/0/#inbox');
    manager.suspendAllAccounts();

    viewHooks.onViewCreated = (view) => {
      (view.webContents.executeJavaScript as unknown as Mock).mockResolvedValue(true);
    };

    manager.focusSearchInActiveView();

    await vi.waitFor(() => {
      const wokenWc = manager.getWebContentsViewForAccount(
        'account_personal' as AccountId,
      )!.webContents;
      expect(wokenWc.loadURL).toHaveBeenCalledWith('https://mail.google.com/mail/u/0/#inbox');
      expect(wokenWc.executeJavaScript).toHaveBeenCalledWith(
        expect.stringMatching(/input\[name=\\?"q\\?"\]/),
      );
    });
  });

  it('wakes a suspended account for a compose pop-out', async () => {
    const prevWc = manager.getActiveWebContentsView()!.webContents;
    (prevWc.getURL as unknown as Mock).mockReturnValue('https://mail.google.com/mail/u/0/#inbox');
    manager.suspendAllAccounts();

    viewHooks.onViewCreated = (view) => {
      (view.webContents.executeJavaScript as unknown as Mock).mockResolvedValue(true);
    };

    const pending = manager.triggerComposePopout();
    const wokenWc = manager.getWebContentsViewForAccount(
      'account_personal' as AccountId,
    )!.webContents;

    await vi.waitFor(() => {
      expect(
        (wokenWc.executeJavaScript as unknown as Mock).mock.calls.length,
      ).toBeGreaterThanOrEqual(2);
    });

    // Gmail creates the window through `did-create-window`, which the mock never
    // fires on its own; stand in for it so the call does not sit on its timeout.
    const handler = (wokenWc.on as unknown as Mock).mock.calls
      .filter(([event]) => event === 'did-create-window')
      .pop()?.[1] as (win: unknown) => void;
    const composeWin = {
      once: vi.fn(),
      webContents: { on: vi.fn(), setWindowOpenHandler: vi.fn() },
    };
    handler(composeWin);

    await expect(pending).resolves.toBe(composeWin);
  });

  it('composes from the account it was given, not the one on screen', async () => {
    // A caller that has just picked an account passes it, because `switchAccount` can
    // defer behind a thread open and leave `activeAccountId` on the other account.
    const added = manager.addAccount('Work', '#ef4444');

    viewHooks.onViewCreated = (view) => {
      (view.webContents.executeJavaScript as unknown as Mock).mockResolvedValue(true);
    };

    void manager.triggerComposePopout(undefined, added.id);

    await vi.waitFor(() => {
      const workWc = manager.getWebContentsViewForAccount(added.id)!.webContents;
      const composeClick = (workWc.executeJavaScript as unknown as Mock).mock.calls.some(
        ([script]) => typeof script === 'string' && script.includes('metaKey'),
      );
      expect(composeClick).toBe(true);
    });
    // The account on screen was not the one asked for, and it was left alone.
    expect(manager.getActiveAccountId()).toBe('account_personal');
  });

  it('names the fields a timed-out pop-out dropped, at warn', async () => {
    vi.useFakeTimers();
    try {
      logWarn.mockClear();
      const wc = manager.getActiveWebContentsView()!.webContents;
      (wc.executeJavaScript as unknown as Mock).mockResolvedValue(true);

      const pending = manager.triggerComposePopout({ to: 'alex@corp.com', subject: 'Hi' });
      await vi.advanceTimersByTimeAsync(15001);

      await expect(pending).resolves.toBeNull();
      // The values are the draft and do not belong in main.log; the field names do.
      expect(logWarn).toHaveBeenCalledWith(expect.stringContaining('dropping fields to, subject'));
      expect(logWarn).not.toHaveBeenCalledWith(expect.stringContaining('alex@corp.com'));
    } finally {
      vi.useRealTimers();
    }
  });

  it('wakes a suspended account when the system resumes', async () => {
    const prevWc = manager.getActiveWebContentsView()!.webContents;
    (prevWc.getURL as unknown as Mock).mockReturnValue('https://mail.google.com/mail/u/0/#inbox');
    manager.suspendAllAccounts();

    manager.reloadActiveViewOnResume();

    // 18 of 27 resume wakes in the logs reloaded nothing because the active
    // account had no renderer; the wake is what makes the reload land.
    await vi.waitFor(() => {
      const wokenWc = manager.getWebContentsViewForAccount(
        'account_personal' as AccountId,
      )!.webContents;
      expect(wokenWc.loadURL).toHaveBeenCalledWith('https://mail.google.com/mail/u/0/#inbox');
      expect(wokenWc.reload).toHaveBeenCalled();
    });
  });

  it('rebuilds the active account view on reloadActiveView', () => {
    const oldView = manager.getActiveWebContentsView()!;
    const oldWc = oldView.webContents;
    (oldWc.getURL as unknown as Mock).mockReturnValue('https://mail.google.com/mail/u/0/#starred');

    manager.reloadActiveView();

    const newView = manager.getActiveWebContentsView()!;
    expect(newView).not.toBe(oldView);
    expect(oldWc.close).toHaveBeenCalled();
    expect(newView.webContents.loadURL).toHaveBeenCalledWith(
      'https://mail.google.com/mail/u/0/#starred',
    );
  });

  it('wakes a suspended account to run a tray search', async () => {
    const prevWc = manager.getActiveWebContentsView()!.webContents;
    (prevWc.getURL as unknown as Mock).mockReturnValue('https://mail.google.com/mail/u/0/#inbox');
    manager.suspendAllAccounts();

    manager.openInAccount(undefined, 'https://mail.google.com/mail/u/0/#search/invoice');

    // The search field may name no account, and the one it runs in may be suspended
    // with the window hidden. One call has to switch it awake and then navigate it.
    await vi.waitFor(() => {
      const wokenWc = manager.getWebContentsViewForAccount(
        'account_personal' as AccountId,
      )!.webContents;
      expect(wokenWc.loadURL).toHaveBeenCalledWith(
        'https://mail.google.com/mail/u/0/#search/invoice',
      );
    });
  });

  it('switches and opens accounts using an email address', async () => {
    const work = manager.addAccount('Work', '#3b82f6');
    work.email = 'work@corp.com';

    expect(manager.getActiveAccountId()).toBe('account_personal');

    manager.switchAccount('WORK@CORP.COM' as AccountId);
    expect(manager.getActiveAccountId()).toBe(work.id);

    const wc = manager.getActiveWebContentsView()!.webContents;
    const load = wc.loadURL as unknown as Mock;
    load.mockClear();

    manager.openInAccount('work@corp.com' as AccountId, 'https://mail.google.com/mail/u/0/#sent');
    await vi.waitFor(() => {
      expect(load).toHaveBeenCalledWith('https://mail.google.com/mail/u/0/#sent');
    });
  });

  it('re-suspends the account on screen when an action wakes it while the window is hidden', async () => {
    vi.useFakeTimers();
    try {
      // The account on screen is only ever suspended while the window is hidden, so
      // an action that wakes it then has to hand the renderer back to the timer.
      emitWindowEvent('hide');
      manager.setSuspendDelayMinutes(1);

      const wc = manager.getActiveWebContentsView()!.webContents;
      const run = wc.executeJavaScript as unknown as Mock;
      (wc.getURL as unknown as Mock).mockReturnValue('https://mail.google.com/mail/u/0/#inbox');
      run.mockResolvedValue(true);
      manager.suspendAllAccounts();
      expect(manager.isAccountLoaded('account_personal' as AccountId)).toBe(false);

      await manager.triggerMailAction('archive', 'account_personal' as AccountId);
      expect(manager.isAccountLoaded('account_personal' as AccountId)).toBe(true);

      vi.advanceTimersByTime(60 * 1000);
      expect(manager.isAccountLoaded('account_personal' as AccountId)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('thread actions', () => {
  it('offers triage as everything except opening', () => {
    // Four surfaces reach performThreadAction and each used to carry its own list.
    // Only `open` raises the window, which is the whole distinction.
    expect([...THREAD_ACTIONS]).toContain('open');
    expect([...TRIAGE_ACTIONS]).not.toContain('open');
    expect([...TRIAGE_ACTIONS].sort()).toEqual(
      [...THREAD_ACTIONS].filter((a) => a !== 'open').sort(),
    );
  });

  it('refuses a string that is not an action rather than guessing one', () => {
    expect(asThreadAction('archive')).toBe('archive');
    expect(asThreadAction('Archive')).toBeUndefined();
    expect(asThreadAction('reply')).toBeUndefined();
    expect(asThreadAction(undefined)).toBeUndefined();
    expect(asThreadAction(7)).toBeUndefined();
  });

  it('refuses to open from a surface that only triages', () => {
    // A popover row and a notification button must never raise the window.
    expect(asThreadAction('open', TRIAGE_ACTIONS)).toBeUndefined();
    expect(asThreadAction('markUnread', TRIAGE_ACTIONS)).toBe('markUnread');
  });
});

describe('holding triage while the view is busy', () => {
  let manager: AccountsManager;
  let mailboxes: MailboxSources;

  beforeEach(() => {
    const settings = makeFakeSettingsStore();
    const store = makeAccountStore();
    mailboxes = new MailboxSources(store, settings);
    manager = new AccountsManager(
      new BaseWindow(),
      '/path/to/preload.js',
      settings,
      store,
      undefined,
      mailboxes,
    );
    manager.initialize();
  });

  afterEach(() => {
    mailboxes.stopMailboxSources();
    mailboxes.dispose();
    manager.dispose();
  });

  /** The script `routeToThread` sends, which is the one that is retried. */
  const routeAttempts = (run: Mock) =>
    run.mock.calls.map(([s]) => String(s)).filter((s) => s.includes('__magimailPrevHash')).length;

  function view() {
    const wc = manager.getActiveWebContentsView()!.webContents;
    (wc.getURL as unknown as Mock).mockReturnValue('https://mail.google.com/mail/u/0/#inbox');
    (wc.getTitle as unknown as Mock).mockReturnValue('Inbox');
    const run = wc.executeJavaScript as unknown as Mock;
    run.mockClear();
    // Refuses the route and reports itself busy, the way an open compose does.
    run.mockImplementation((script: string) =>
      Promise.resolve(!String(script).includes('__magimailPrevHash')),
    );
    return run;
  }

  it('executes background triage immediately via mailbox source without being blocked by open compose editor', async () => {
    const run = view();
    const source = mailboxes.getMailboxSource('account_personal' as AccountId);
    expect(source).toBeDefined();
    const triageSpy = vi.spyOn(source!, 'triageThread').mockResolvedValue(true);

    const result = await manager.performThreadAction(
      'account_personal' as AccountId,
      'msg_1',
      'archive',
    );
    expect(result).toBe(true);
    expect(triageSpy).toHaveBeenCalledWith('msg_1', 'archive');
    // Background triage does not attempt to route the view
    expect(routeAttempts(run)).toBe(0);
  });

  it('drops a refused open rather than raising the window later', async () => {
    const run = view();
    vi.useFakeTimers();

    await manager.performThreadAction('account_personal' as AccountId, 'msg_1', 'open');
    const refused = routeAttempts(run);

    run.mockImplementation(() => Promise.resolve(false));
    await vi.advanceTimersByTimeAsync(20_000);
    vi.useRealTimers();

    // Arriving five minutes late, over whatever the user moved on to, is worse than
    // not arriving.
    expect(routeAttempts(run)).toBe(refused);
  });

  it('unwraps tracking redirectors when opening external links', () => {
    const wc = manager.getActiveWebContentsView()!.webContents;
    const openHandler = (
      wc.setWindowOpenHandler as unknown as Mock
    ).mock.calls.pop()?.[0] as (details: { url: string }) => { action: string };

    const result = openHandler({
      url: 'https://www.google.com/url?q=https://app.todoist.com/app/task/12345&usd=1',
    });
    expect(result).toEqual({ action: 'deny' });
    expect(shell.openExternal).toHaveBeenCalledWith('https://app.todoist.com/app/task/12345');
  });

  it('unwraps tracking redirectors when navigating to an external link', () => {
    const wc = manager.getActiveWebContentsView()!.webContents;
    const willNavigateHandler = (wc.on as unknown as Mock).mock.calls
      .filter(([event]) => event === 'will-navigate')
      .pop()?.[1] as (event: { preventDefault: () => void }, url: string) => void;

    const event = { preventDefault: vi.fn() };
    willNavigateHandler(
      event,
      'https://www.google.com/url?q=https://www.notion.so/my-page-123&usd=1',
    );
    expect(event.preventDefault).toHaveBeenCalled();
    expect(shell.openExternal).toHaveBeenCalledWith('https://www.notion.so/my-page-123');
  });

  it('opens Zoom links in native desktop client when installed', async () => {
    hasApplicationForUrl.mockReturnValue(true);
    const wc = manager.getActiveWebContentsView()!.webContents;
    const openHandler = (
      wc.setWindowOpenHandler as unknown as Mock
    ).mock.calls.pop()?.[0] as (details: { url: string }) => { action: string };

    const result = openHandler({
      url: 'https://zoom.us/j/1234567890?pwd=abc',
    });
    expect(result).toEqual({ action: 'deny' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(hasApplicationForUrl).toHaveBeenCalledWith(
      'zoommtg://zoom.us/join?action=join&confno=1234567890&pwd=abc',
    );
    expect(shell.openExternal).toHaveBeenCalledWith(
      'zoommtg://zoom.us/join?action=join&confno=1234567890&pwd=abc',
    );
  });

  it('falls back to browser when Zoom is not installed', async () => {
    hasApplicationForUrl.mockReturnValue(false);
    const wc = manager.getActiveWebContentsView()!.webContents;
    const openHandler = (
      wc.setWindowOpenHandler as unknown as Mock
    ).mock.calls.pop()?.[0] as (details: { url: string }) => { action: string };

    const result = openHandler({
      url: 'https://zoom.us/j/1234567890?pwd=abc',
    });
    expect(result).toEqual({ action: 'deny' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(shell.openExternal).toHaveBeenCalledWith('https://zoom.us/j/1234567890?pwd=abc');
  });

  it('opens Teams links in native desktop client when installed', async () => {
    hasApplicationForUrl.mockReturnValue(true);
    const wc = manager.getActiveWebContentsView()!.webContents;
    const willNavigateHandler = (wc.on as unknown as Mock).mock.calls
      .filter(([event]) => event === 'will-navigate')
      .pop()?.[1] as (event: { preventDefault: () => void }, url: string) => void;

    const event = { preventDefault: vi.fn() };
    willNavigateHandler(event, 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_xyz');
    expect(event.preventDefault).toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(shell.openExternal).toHaveBeenCalledWith(
      'msteams://teams.microsoft.com/l/meetup-join/19%3ameeting_xyz',
    );
  });
});

/**
 * What the manager does on the way out of a window.
 *
 * `suspendAllAccounts` runs from the window's `closed` handler, and a suspend timer
 * armed before the window went can fire after it, so the contentView is not always
 * there to detach from. The renderer still has to be released.
 */
describe('releasing account views on teardown', () => {
  it('releases the views when the window has gone, without touching its contentView', () => {
    const win = new BaseWindow();
    const manager = new AccountsManager(
      win,
      '/path/to/preload.js',
      makeFakeSettingsStore(),
      makeAccountStore(),
    );
    manager.initialize();
    const wc = manager.getActiveWebContentsView()!.webContents;

    // The state a suspend timer fires in five minutes after the window closed.
    (win as unknown as { isDestroyed: () => boolean }).isDestroyed = () => true;

    expect(() => manager.suspendAllAccounts()).not.toThrow();
    expect(wc.close).toHaveBeenCalled();
  });
});

describe('calendar event source resolution', () => {
  let win: BaseWindow;
  let manager: AccountsManager;

  beforeEach(() => {
    win = new BaseWindow();
    manager = new AccountsManager(
      win,
      '/path/to/preload.js',
      makeFakeSettingsStore(),
      makeAccountStore(),
    );
    manager.initialize();
  });

  describe('extractThreadIdFromUrl', () => {
    it('extracts thread ID from standard mailbox thread hashes', () => {
      expect(
        manager.extractThreadIdFromUrl('https://mail.google.com/mail/u/0/#inbox/FMfcgzQXKq'),
      ).toBe('FMfcgzQXKq');
      expect(
        manager.extractThreadIdFromUrl('https://mail.google.com/mail/u/0/#all/18fa24b91ac051'),
      ).toBe('18fa24b91ac051');
      expect(
        manager.extractThreadIdFromUrl('https://mail.google.com/mail/u/0/#sent/18fa24b91ac051'),
      ).toBe('18fa24b91ac051');
      expect(
        manager.extractThreadIdFromUrl(
          'https://mail.google.com/mail/u/0/#label/Trips/18fa24b91ac051',
        ),
      ).toBe('18fa24b91ac051');
    });

    it('extracts thread ID from query parameters th and permthid', () => {
      expect(
        manager.extractThreadIdFromUrl('https://mail.google.com/mail/u/0/?th=18fa24b91ac051'),
      ).toBe('18fa24b91ac051');
      expect(
        manager.extractThreadIdFromUrl(
          'https://mail.google.com/mail/u/0/?permthid=thread-f:1800000000000000',
        ),
      ).toBe('thread-f:1800000000000000');
    });

    it('extracts thread permalink hashes', () => {
      expect(
        manager.extractThreadIdFromUrl(
          'https://mail.google.com/mail/u/0/#thread-f:1800000000000000',
        ),
      ).toBe('thread-f:1800000000000000');
    });

    it('extracts a permalink reference sitting under a mailbox name', () => {
      // The extraction answered this before the gate did, on length alone; the gate is what
      // now agrees with it. Kept as a floor for the refactor rather than as evidence of the fix.
      expect(
        manager.extractThreadIdFromUrl(
          'https://mail.google.com/mail/u/0/#inbox/thread-f:1876779786492597973',
        ),
      ).toBe('thread-f:1876779786492597973');
      expect(
        manager.extractThreadIdFromUrl(
          'https://mail.google.com/mail/u/0/#label/Trips/thread-f:1876779786492597973',
        ),
      ).toBe('thread-f:1876779786492597973');
    });

    it('returns null for non-thread URLs and calendar source URLs without thread IDs', () => {
      expect(manager.extractThreadIdFromUrl('https://mail.google.com/mail/u/0/#inbox')).toBeNull();
      expect(
        manager.extractThreadIdFromUrl('https://mail.google.com/mail/u/0/#inbox/p2'),
      ).toBeNull();
      expect(
        manager.extractThreadIdFromUrl(
          'https://mail.google.com/mail?extsrc=cal&plid=ACUX6DNwTK67PHrtKuZt6DrTTz3oL-Ztw6XYr8A',
        ),
      ).toBeNull();
      expect(manager.extractThreadIdFromUrl('not a url')).toBeNull();
    });
  });

  describe('resolveCalendarEventSource', () => {
    it('opens thread immediately when URL contains direct thread ID', async () => {
      const perform = vi.spyOn(manager, 'performThreadAction').mockResolvedValue(true);
      await manager.resolveCalendarEventSource(
        'account_personal' as AccountId,
        'https://mail.google.com/mail/u/0/#inbox/18fa24b91ac051',
      );
      expect(perform).toHaveBeenCalledWith('account_personal', '18fa24b91ac051', 'open');
    });

    it('intercepts extsrc=cal in openInAccount and triggers resolution', async () => {
      const resolveSpy = vi.spyOn(manager, 'resolveCalendarEventSource').mockResolvedValue(true);
      manager.openInAccount(
        'account_personal' as AccountId,
        'https://mail.google.com/mail?extsrc=cal&plid=ACUX6DNwTK67PHrtKuZt6DrTTz3oL-Ztw6XYr8A',
      );
      expect(resolveSpy).toHaveBeenCalledWith(
        'account_personal',
        'https://mail.google.com/mail?extsrc=cal&plid=ACUX6DNwTK67PHrtKuZt6DrTTz3oL-Ztw6XYr8A',
      );
    });

    it('observes the resolver DOM via waitUntil on did-finish-load rather than fixed retry timers', async () => {
      const perform = vi.spyOn(manager, 'performThreadAction').mockResolvedValue(true);
      const { BrowserWindow } = await import('electron');
      const scripts: string[] = [];

      const resolvePromise = manager.resolveCalendarEventSource(
        'account_personal' as AccountId,
        'https://mail.google.com/mail?extsrc=cal&plid=ACUX6DNwTK67PHrtKuZt6DrTTz3oL-Ztw6XYr8A',
      );
      const resolverWin = (
        BrowserWindow as unknown as {
          __lastCreated?: {
            webContents: {
              __handlers: Map<string, () => void>;
              getURL: Mock;
              executeJavaScript: Mock;
            };
          };
        }
      ).__lastCreated;
      expect(resolverWin).toBeDefined();

      const wc = resolverWin!.webContents as unknown as {
        __handlers: Map<string, () => void>;
        getURL: Mock;
        executeJavaScript: Mock;
      };
      wc.getURL.mockReturnValue(
        'https://mail.google.com/mail?extsrc=cal&plid=ACUX6DNwTK67PHrtKuZt6DrTTz3oL-Ztw6XYr8A',
      );
      wc.executeJavaScript.mockImplementation(async (script: string) => {
        scripts.push(script);
        return '18fa24b91ac051';
      });

      await resolvePromise;
      wc.__handlers.get('did-finish-load')?.();
      await vi.waitFor(() =>
        expect(perform).toHaveBeenCalledWith('account_personal', '18fa24b91ac051', 'open'),
      );
      expect(scripts.some((s) => s.includes("label: 'cal-source'"))).toBe(true);
    });
  });
});

describe('withdrawing delivered banners when a thread opens', () => {
  let manager: AccountsManager;
  let mailboxes: MailboxSources;

  beforeEach(() => {
    for (const spy of Object.values(deliveredBanners)) {
      if (typeof spy === 'function' && 'mockClear' in spy) spy.mockClear();
    }
    const settings = makeFakeSettingsStore();
    const store = makeAccountStore();
    mailboxes = new MailboxSources(store, settings);
    manager = new AccountsManager(
      new BaseWindow(),
      '/path/to/preload.js',
      settings,
      store,
      undefined,
      mailboxes,
    );
    manager.initialize();
  });

  afterEach(() => {
    mailboxes.stopMailboxSources();
    mailboxes.dispose();
    manager.suspendAllAccounts();
    manager.dispose();
  });

  function activeWebContents() {
    const view = manager.getActiveWebContentsView();
    expect(view).toBeDefined();
    return view!.webContents;
  }

  it('withdraws the thread’s banner when an open succeeds', async () => {
    const wc = activeWebContents();
    const run = wc.executeJavaScript as unknown as Mock;
    run.mockImplementation((script: string) => {
      const body = String(script);
      if (body.includes('location.hash =')) return Promise.resolve('');
      if (body.includes('data-thread-perm-id')) return Promise.resolve([]);
      return Promise.resolve(false);
    });

    const opened = await manager.performThreadAction(
      'account_personal' as AccountId,
      'th-open',
      'open',
    );

    expect(opened).toBe(true);
    expect(deliveredBanners.withdrawDeliveredBannersForThread).toHaveBeenCalledWith(
      'account_personal',
      expect.arrayContaining(['th-open']),
      'open',
    );
  });

  it('matches the thread by the legacy ids Gmail renders after canonicalising the URL', async () => {
    const wc = activeWebContents();
    const run = wc.executeJavaScript as unknown as Mock;
    let routed = false;
    (wc.getURL as unknown as Mock).mockImplementation(() =>
      routed
        ? 'https://mail.google.com/mail/u/0/#inbox/FMfcgzGxTcanonical00000000000001'
        : 'https://mail.google.com/mail/u/0/#inbox',
    );
    run.mockImplementation((script: string) => {
      const body = String(script);
      if (body.includes('location.hash =')) {
        routed = true;
        return Promise.resolve('');
      }
      if (body.includes('data-thread-perm-id')) {
        return Promise.resolve([
          'thread-f:1873497444986126337',
          '1a00000000000001',
          'FMfcgzGxTcanonical00000000000001',
        ]);
      }
      return Promise.resolve(false);
    });

    const opened = await manager.performThreadAction(
      'account_personal' as AccountId,
      'FMfcgzGxTcanonical00000000000001',
      'open',
    );

    expect(opened).toBe(true);
    expect(deliveredBanners.withdrawDeliveredBannersForThread).toHaveBeenCalledWith(
      'account_personal',
      expect.arrayContaining(['FMfcgzGxTcanonical00000000000001', '1a00000000000001']),
      'open',
    );
  });

  it('withdraws when Gmail navigates to a thread inside the window', async () => {
    const wc = activeWebContents();
    const url = 'https://mail.google.com/mail/u/0/#inbox/FMfcgzGxTnavigated000000000001';
    (wc.getURL as unknown as Mock).mockReturnValue(url);
    (wc.executeJavaScript as unknown as Mock).mockImplementation((script: string) =>
      String(script).includes('data-thread-perm-id')
        ? Promise.resolve(['FMfcgzGxTnavigated000000000001', '1a00000000000006'])
        : Promise.resolve(false),
    );

    (wc as unknown as ViewStub['webContents'])._trigger('did-navigate-in-page', {}, url);

    await vi.waitFor(() =>
      expect(deliveredBanners.withdrawDeliveredBannersForThread).toHaveBeenCalledWith(
        'account_personal',
        expect.arrayContaining(['FMfcgzGxTnavigated000000000001', '1a00000000000006']),
        'window navigation',
      ),
    );
  });

  it('forgets the account’s delivered banners when the account is removed', () => {
    const added = manager.addAccount('Work', '#ef4444');
    deliveredBanners.forgetDeliveredBanners.mockClear();

    manager.removeAccount(added.id);

    expect(deliveredBanners.forgetDeliveredBanners).toHaveBeenCalledWith(added.id);
  });

  it('sweeps orphaned delivered banners on startup', () => {
    expect(deliveredBanners.sweepOrphanedDeliveredBanners).toHaveBeenCalledWith([
      'account_personal',
    ]);
  });
});
