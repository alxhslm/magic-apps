import type { AccountId } from '@magic-apps/core';
import { describe, it, expect, vi, beforeEach, afterAll, type Mock } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { BaseWindow, session } from 'electron';
import { AccountsManager } from '../../../../src/main/windows/accounts-manager.js';
import { MailboxSources } from '../../../../src/main/owners/mailbox/mailbox-sources.js';
import type { HybridFeedSource } from '../../../../src/main/owners/mailbox/hybrid-feed-source.js';
import type { MailboxSource } from '../../../../src/main/owners/mailbox/types.js';
import {
  loadUnreadCounts,
  saveUnreadCounts,
} from '../../../../src/main/owners/mailbox/unread-count-store.js';
import { setFocusFilter } from '../../../../src/main/owners/focus-filter/focus-filter-manager.js';
import { makeAccountStore } from '../../../helpers/fake-accounts.js';
import { makeFakeSettingsStore } from '../../../helpers/fake-settings-store.js';

const TEST_USER_DATA = vi.hoisted(() => `/tmp/magimail-sources-test-${process.pid}-${Date.now()}`);
const deliveredBanners = vi.hoisted(() => ({
  bannerNotificationId: (messageId: string) => `magimail.${messageId}`,
  trackDeliveredBanners: vi.fn(),
  withdrawDeliveredBannersForThread: vi.fn(() => []),
  reconcileDeliveredBannersWithCache: vi.fn(() => []),
  reconcileDeliveredBannersWithFeed: vi.fn(() => []),
  forgetDeliveredBanners: vi.fn(),
  sweepOrphanedDeliveredBanners: vi.fn(),
}));

vi.mock(
  '../../../../src/main/owners/delivered-banners/delivered-banners.js',
  () => deliveredBanners,
);

vi.mock('../../../../src/main/native/native-toolbar.js', () => ({
  attachNativeToolbar: vi.fn(),
  updateNativeToolbarAccounts: vi.fn(),
  setNativeToolbarItemEnabled: vi.fn(),
  setNativeToolbarShareUrl: vi.fn(),
  showNativeSharingPicker: vi.fn(),
}));

vi.mock('../../../../src/main/native/native-widgets.js', async () => {
  const { makeWidgetsStub } = await import('../../../native-stubs.js');
  return makeWidgetsStub({ appGroupContainerPath: vi.fn(() => null) });
});

vi.mock('@magic-apps/core/logger', async () => {
  const { makeLoggerStub } = await import('../../../native-stubs.js');
  return makeLoggerStub();
});

vi.mock('electron', async () => {
  const { makeElectronStub, makeWebContentsStub } = await import('../../../native-stubs.js');
  const electron = makeElectronStub({
    makeWebContents: ({ partition }) =>
      makeWebContentsStub({
        partition,
        url: 'https://mail.google.com/mail/u/0/#inbox',
        overrides: { executeJavaScript: vi.fn().mockResolvedValue(false) },
      }),
  });
  vi.mocked(electron.app.getPath).mockReturnValue(TEST_USER_DATA);
  return electron;
});

const ACCOUNT = 'account_personal' as AccountId;

const pollerFor = (source: MailboxSource | undefined) =>
  (source as HybridFeedSource | undefined)?.getPoller();
const PARTITION = 'persist:magimail_personal';

const EMPTY_FEED = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://purl.org/atom/ns#" version="0.3"><fullcount>0</fullcount></feed>`;

function feedWithMessage(id: string): string {
  const issued = new Date().toISOString();
  return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://purl.org/atom/ns#" version="0.3">
  <fullcount>1</fullcount>
  <entry>
    <title>Fresh message</title>
    <summary>Body</summary>
    <link rel="alternate" href="https://mail.google.com/mail?message_id=${id}" type="text/html"/>
    <modified>${issued}</modified>
    <issued>${issued}</issued>
    <id>tag:gmail.google.com,2004:${id}</id>
    <author><name>Alice</name><email>alice@example.com</email></author>
  </entry>
</feed>`;
}

/** Answer the root feed from a queue and every category sub-feed with an empty one. */
function queueFeeds(partition: string, ...xmls: string[]): void {
  const ses = session.fromPartition(partition) as unknown as { fetch: Mock };
  let next = 0;
  ses.fetch = vi.fn((url: string) =>
    Promise.resolve({
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () =>
        url.endsWith('/feed/atom') ? xmls[Math.min(next++, xmls.length - 1)] : EMPTY_FEED,
    }),
  );
}

describe('process-lifetime mailbox sources', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setFocusFilter(null);
    fs.rmSync(TEST_USER_DATA, { recursive: true, force: true });
  });

  afterAll(() => {
    fs.rmSync(TEST_USER_DATA, { recursive: true, force: true });
  });

  it('keeps one source per account when the window closes and a second manager is built', () => {
    const store = makeAccountStore();
    const settings = makeFakeSettingsStore();
    const mailboxes = new MailboxSources(store, settings);

    const first = new AccountsManager(
      new BaseWindow(),
      '/preload.js',
      settings,
      store,
      undefined,
      mailboxes,
    );
    first.initialize();
    const source = mailboxes.getMailboxSource(ACCOUNT)!;
    const poller = pollerFor(source)!;
    const stop = vi.spyOn(source, 'stop');

    first.dispose();
    expect(stop).not.toHaveBeenCalled();
    expect(mailboxes.getMailboxSources().size).toBe(1);

    const second = new AccountsManager(
      new BaseWindow(),
      '/preload.js',
      settings,
      store,
      undefined,
      mailboxes,
    );
    second.initialize();

    expect(mailboxes.getMailboxSources().size).toBe(1);
    expect(mailboxes.getMailboxSource(ACCOUNT)).toBe(source);
    expect(pollerFor(mailboxes.getMailboxSource(ACCOUNT))).toBe(poller);

    second.dispose();
    mailboxes.stopMailboxSources();
    mailboxes.dispose();
  });

  it('polls and reports results with no window, so background notifications still fire', async () => {
    const store = makeAccountStore();
    const settings = makeFakeSettingsStore();
    const onPollResult = vi.fn();
    const onUnreadChanged = vi.fn();
    const onArrivalsChanged = vi.fn();
    const mailboxes = new MailboxSources(store, settings, {
      onPollResult,
      onUnreadChanged,
      onArrivalsChanged,
    });
    const source = mailboxes.getMailboxSource(ACCOUNT)!;
    const poller = pollerFor(source)!;
    queueFeeds(PARTITION, EMPTY_FEED, feedWithMessage('1800000000001'));
    // Building the sources reported nothing; only the poll is news.
    expect(onArrivalsChanged).not.toHaveBeenCalled();

    await poller.pollNow();
    await poller.pollNow();

    expect(onPollResult).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: ACCOUNT,
        status: 'ok',
        newMessages: [expect.objectContaining({ id: '1800000000001' })],
      }),
    );
    expect(store.get(ACCOUNT)?.unreadCount).toBe(1);
    expect(onUnreadChanged).toHaveBeenCalled();
    expect(mailboxes.getFocusedArrivals()).toEqual({ count: 1, incomplete: false });
    // The arrival count is reported to main, which owns the dock badge; the source no
    // longer writes it.
    expect(onArrivalsChanged).toHaveBeenLastCalledWith({ count: 1, incomplete: false });

    mailboxes.stopMailboxSources();
    mailboxes.dispose();
  });

  it('tracks feed restriction and poll-log state with the mailbox owner and prunes it', () => {
    const store = makeAccountStore();
    const settings = makeFakeSettingsStore();
    const mailboxes = new MailboxSources(store, settings);
    const handlePoll = (
      mailboxes as unknown as {
        handlePollResult(result: {
          accountId: AccountId;
          newMessages: [];
          status: 'restricted' | 'ok';
        }): void;
      }
    ).handlePollResult.bind(mailboxes);

    expect(mailboxes.hasRestrictedAccounts()).toBe(false);
    handlePoll({ accountId: ACCOUNT, newMessages: [], status: 'restricted' });
    expect(mailboxes.hasRestrictedAccounts()).toBe(true);

    expect(mailboxes.rememberPollApplied(ACCOUNT, 3)).toBe(true);
    expect(mailboxes.rememberPollApplied(ACCOUNT, 3)).toBe(false);

    mailboxes.forgetAccountState([]);
    expect(mailboxes.hasRestrictedAccounts()).toBe(false);
    expect(mailboxes.rememberPollApplied(ACCOUNT, 3)).toBe(true);

    handlePoll({ accountId: ACCOUNT, newMessages: [], status: 'restricted' });
    expect(mailboxes.hasRestrictedAccounts()).toBe(true);
    handlePoll({ accountId: ACCOUNT, newMessages: [], status: 'ok' });
    expect(mailboxes.hasRestrictedAccounts()).toBe(false);

    handlePoll({ accountId: ACCOUNT, newMessages: [], status: 'restricted' });
    store.remove(ACCOUNT);
    expect(mailboxes.hasRestrictedAccounts()).toBe(false);

    mailboxes.stopMailboxSources();
    mailboxes.dispose();
  });

  it('stops a removed account source and clears its persisted state with no window', () => {
    const store = makeAccountStore();
    const settings = makeFakeSettingsStore();
    const onArrivalsChanged = vi.fn();
    const mailboxes = new MailboxSources(store, settings, { onArrivalsChanged });
    const source = mailboxes.getMailboxSource(ACCOUNT)!;
    const poller = pollerFor(source)!;
    const stop = vi.spyOn(poller, 'stop');
    const stateFile = path.join(TEST_USER_DATA, 'atom-state', `${ACCOUNT}.json`);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({ seenIds: ['old-message'] }));
    saveUnreadCounts(ACCOUNT, { total: 5, badge: 4 });

    store.remove(ACCOUNT);

    expect(stop).toHaveBeenCalled();
    expect(mailboxes.getMailboxSource(ACCOUNT)).toBeUndefined();
    expect(fs.existsSync(stateFile)).toBe(false);
    expect(loadUnreadCounts()[ACCOUNT]).toBeUndefined();
    expect(deliveredBanners.forgetDeliveredBanners).toHaveBeenCalledWith(ACCOUNT);
    expect(mailboxes.getFocusedArrivals()).toEqual({ count: 0, incomplete: false });
    expect(onArrivalsChanged).toHaveBeenLastCalledWith({ count: 0, incomplete: false });

    mailboxes.dispose();
  });

  it('ignores a poll that finishes after its account was removed', async () => {
    const store = makeAccountStore();
    const settings = makeFakeSettingsStore();
    const onPollResult = vi.fn();
    const mailboxes = new MailboxSources(store, settings, { onPollResult });
    const source = mailboxes.getMailboxSource(ACCOUNT)!;
    const poller = pollerFor(source)!;
    const ses = session.fromPartition(PARTITION) as unknown as { fetch: Mock };
    let release!: (value: unknown) => void;
    let firstFetch = true;
    ses.fetch = vi.fn(() => {
      if (firstFetch) {
        firstFetch = false;
        return new Promise((resolve) => {
          release = resolve;
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => EMPTY_FEED,
      });
    });

    const poll = poller.pollNow();
    await vi.waitFor(() => expect(release).toBeDefined());
    store.remove(ACCOUNT);
    release({
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => EMPTY_FEED,
    });
    await Promise.allSettled([poll]);

    expect(onPollResult).not.toHaveBeenCalled();
    expect(mailboxes.getMailboxSource(ACCOUNT)).toBeUndefined();
    expect(mailboxes.getFocusedArrivals()).toEqual({ count: 0, incomplete: false });
    mailboxes.dispose();
  });

  it('keeps the category state with the mailbox owner across a window rebuild', () => {
    const store = makeAccountStore();
    const settings = makeFakeSettingsStore();
    const mailboxes = new MailboxSources(store, settings);
    const source = mailboxes.getMailboxSource(ACCOUNT)!;
    const told = vi.spyOn(source, 'setFocusAndMissingCategories');

    // The page shows only the Inbox tab, and no Inbox source answers for the account.
    mailboxes.handleDomUnreadReport(ACCOUNT, {
      timestamp: 1,
      counts: { inbox: 2 },
      presentCategories: ['inbox'],
    });
    mailboxes.handleInboxSourceStatus(ACCOUNT, false);
    const absent = mailboxes.getAbsentCategoriesForAccount(ACCOUNT);
    expect(absent).toEqual(['updates', 'promotions', 'social']);
    expect(told).toHaveBeenLastCalledWith(false, absent);

    const first = new AccountsManager(
      new BaseWindow(),
      '/preload.js',
      settings,
      store,
      undefined,
      mailboxes,
    );
    first.initialize();
    // On screen, the poller runs fast and is told the tabs its page leaves out.
    expect(told).toHaveBeenLastCalledWith(true, absent);

    first.dispose();
    // With no window the pollers return to their background cadence, and what the page
    // reported stays with the owner for the next window.
    expect(told).toHaveBeenLastCalledWith(false, []);
    expect(mailboxes.getAbsentCategoriesForAccount(ACCOUNT)).toEqual(absent);

    const second = new AccountsManager(
      new BaseWindow(),
      '/preload.js',
      settings,
      store,
      undefined,
      mailboxes,
    );
    second.initialize();
    expect(told).toHaveBeenLastCalledWith(true, absent);

    second.dispose();
    mailboxes.stopMailboxSources();
    mailboxes.dispose();
  });

  it('creates a source when an account is added and seeds its saved arrival count', () => {
    const store = makeAccountStore([]);
    const settings = makeFakeSettingsStore();
    const stateFile = path.join(TEST_USER_DATA, 'atom-state', `${ACCOUNT}.json`);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(
      stateFile,
      JSON.stringify({ seenIds: [], activeArrivals: ['old-arrival-1', 'old-arrival-2'] }),
    );
    const onArrivalsChanged = vi.fn();
    const mailboxes = new MailboxSources(store, settings, { onArrivalsChanged });

    expect(mailboxes.getMailboxSource(ACCOUNT)).toBeUndefined();
    store.add({
      id: ACCOUNT,
      name: 'Personal',
      partition: PARTITION,
      color: '#a855f7',
      unreadCount: 0,
    });

    const source = mailboxes.getMailboxSource(ACCOUNT)!;
    expect(source).toBeDefined();
    expect((source as HybridFeedSource).getArrivalCount()).toBe(2);
    expect(mailboxes.getFocusedArrivals()).toEqual({ count: 2, incomplete: false });
    expect(onArrivalsChanged).toHaveBeenCalledWith({ count: 2, incomplete: false });

    mailboxes.stopMailboxSources();
    mailboxes.dispose();
  });

  it('reports the arrival counts it starts from only once main owns the sources', () => {
    const store = makeAccountStore();
    const settings = makeFakeSettingsStore();
    const stateFile = path.join(TEST_USER_DATA, 'atom-state', `${ACCOUNT}.json`);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(
      stateFile,
      JSON.stringify({ seenIds: [], activeArrivals: ['old-arrival-1', 'old-arrival-2'] }),
    );
    const onArrivalsChanged = vi.fn();

    const mailboxes = new MailboxSources(store, settings, { onArrivalsChanged });

    // The seed is adopted while the sources are built, with no report: main holds no
    // owner to ask for the total until the constructor has returned.
    expect(mailboxes.getFocusedArrivals()).toEqual({ count: 2, incomplete: false });
    expect(onArrivalsChanged).not.toHaveBeenCalled();

    mailboxes.reportArrivals();

    expect(onArrivalsChanged).toHaveBeenCalledTimes(1);
    expect(onArrivalsChanged).toHaveBeenCalledWith({ count: 2, incomplete: false });

    mailboxes.stopMailboxSources();
    mailboxes.dispose();
  });

  it('passes poll-interval and notification changes to a source with no window', () => {
    const store = makeAccountStore();
    const settings = makeFakeSettingsStore();
    const mailboxes = new MailboxSources(store, settings);
    const source = mailboxes.getMailboxSource(ACCOUNT)!;
    const intervals = vi.spyOn(source, 'setPollIntervals');
    const notifications = vi.spyOn(source, 'updateNotificationSettings');

    mailboxes.setPollIntervals(30, 90);
    mailboxes.updateNotificationSettings({ primary: 'off' });

    expect(intervals).toHaveBeenCalledWith(30, 90);
    expect(notifications).toHaveBeenCalledWith({ primary: 'off' });

    mailboxes.stopMailboxSources();
    mailboxes.dispose();
  });

  it('keeps dock arrival counts across window disposal and updates them with no window', () => {
    const store = makeAccountStore();
    const settings = makeFakeSettingsStore();
    const onArrivalsChanged = vi.fn();
    const mailboxes = new MailboxSources(store, settings, { onArrivalsChanged });
    const manager = new AccountsManager(
      new BaseWindow(),
      '/preload.js',
      settings,
      store,
      undefined,
      mailboxes,
    );
    manager.initialize();

    mailboxes.recordArrivalMetadata(ACCOUNT, 2);
    expect(mailboxes.getFocusedArrivals()).toEqual({ count: 2, incomplete: false });

    manager.dispose();
    expect(mailboxes.getFocusedArrivals()).toEqual({ count: 2, incomplete: false });

    onArrivalsChanged.mockClear();
    mailboxes.recordArrivalMetadata(ACCOUNT, 3, true);
    expect(mailboxes.getFocusedArrivals()).toEqual({ count: 3, incomplete: true });
    // The badge main draws from this is asserted in account-surfaces; what this owner
    // owes is the report, with the sum it may have cut short.
    expect(onArrivalsChanged).toHaveBeenLastCalledWith({ count: 3, incomplete: true });

    mailboxes.stopMailboxSources();
    mailboxes.dispose();
  });
});
