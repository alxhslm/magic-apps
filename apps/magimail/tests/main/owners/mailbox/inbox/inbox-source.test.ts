import type { AccountId } from '@magic-apps/core';
import { describe, it, expect, vi } from 'vitest';
import type { WebContentsView } from 'electron';
import { createInboxSource } from '../../../../../src/main/owners/mailbox/inbox/inbox-source.js';
import { setGmailSyncStateForTest } from '../../../../../src/main/owners/mailbox/gmail-sync-state.js';

const ACCOUNT = 'account_personal' as AccountId;
const PARTITION = 'persist:magimail_personal';

function fakeView(script: () => unknown) {
  const executeJavaScript = vi.fn(async () => script());
  const view = {
    webContents: { isDestroyed: () => false, isLoading: () => false, executeJavaScript },
  } as unknown as WebContentsView;
  return { view, executeJavaScript };
}

const cacheSnapshot = (messages: unknown[], stats: Record<string, unknown> = {}) => ({
  messages,
  stats: { scanned: messages.length, inbox: messages.length, ...stats },
  categoryCounts: {},
  inboxUnreadTotal: 0,
  cacheUpdatedAt: 1_700_000_000_000,
});

function messageEntry(): unknown[] {
  const entry: unknown[] = new Array(72).fill(null);
  entry[0] = 'msg-f:1873497444986126337';
  entry[1] = [1, 'sender@example.com', 'Sender'];
  entry[6] = 1_700_000_000_000;
  entry[7] = 'Subject';
  entry[9] = 'Snippet';
  entry[10] = ['^all', '^i', '^u'];
  entry[55] = '1a00000000000001';
  entry[71] = [1];
  return entry;
}

const threadListBody = JSON.stringify([
  [
    [
      'thread-f:1873497444986126337',
      null,
      [
        null,
        null,
        null,
        null,
        null,
        null,
        [['Subject', null, 0, 'thread-f:1873497444986126337', [messageEntry()]]],
      ],
    ],
  ],
]);

describe('the combined Inbox source', () => {
  it('reads the Gmail cache while the account has one', async () => {
    const onSourceStatus = vi.fn();
    const onCategoryCounts = vi.fn();
    const { view, executeJavaScript } = fakeView(() => cacheSnapshot([], { scanned: 1, inbox: 1 }));
    const source = createInboxSource({
      accountId: ACCOUNT,
      partition: PARTITION,
      getView: () => view,
      onSourceStatus,
      onCategoryCounts,
    });

    await source.read(20);
    expect(executeJavaScript).toHaveBeenCalledTimes(1);
    expect(onSourceStatus).toHaveBeenCalledWith(ACCOUNT, true);
    expect(source.hintReads).toBe(3);
  });

  it('switches to the thread list when Gmail has created no cache database', async () => {
    const onSourceStatus = vi.fn();
    const onCategoryCounts = vi.fn();
    const { view } = fakeView(() => cacheSnapshot([], { reason: 'no-db' }));
    const fetchImpl = vi.fn(
      async (_partition: string, _url: string, _init: RequestInit) =>
        new Response(threadListBody, { status: 200 }),
    );
    setGmailSyncStateForTest(PARTITION, {
      accountIndex: '0',
      headers: { 'X-Framework-Xsrf-Token': 'token' },
      capturedAt: Date.now(),
    });

    const source = createInboxSource({
      accountId: ACCOUNT,
      partition: PARTITION,
      getView: () => view,
      fetchImpl,
      onSourceStatus,
      onCategoryCounts,
    });

    const snapshot = await source.read(20);
    // The thread list answered, so the account has a source with its category counts.
    expect(onSourceStatus).toHaveBeenCalledWith(ACCOUNT, true);
    expect(onCategoryCounts).toHaveBeenCalled();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(snapshot?.messages[0]).toMatchObject({
      id: '1a00000000000001',
      threadRef: 'thread-f:1873497444986126337',
      messageRefs: ['msg-f:1873497444986126337'],
    });

    // The account stays on the thread list: no cache read next time and one hint read.
    await source.read(20);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(source.hintReads).toBe(1);

    setGmailSyncStateForTest(PARTITION, undefined);
  });

  it('caps the rows a thread-list read asks for at the source limit', async () => {
    const { view } = fakeView(() => cacheSnapshot([], { reason: 'no-db' }));
    const fetchImpl = vi.fn(
      async (_partition: string, _url: string, _init: RequestInit) =>
        new Response(threadListBody, { status: 200 }),
    );
    setGmailSyncStateForTest(PARTITION, {
      accountIndex: '0',
      headers: { 'X-Framework-Xsrf-Token': 'token' },
      capturedAt: Date.now(),
    });
    const source = createInboxSource({
      accountId: ACCOUNT,
      partition: PARTITION,
      getView: () => view,
      fetchImpl,
    });

    await source.read(400);
    const init = fetchImpl.mock.calls[0][2];
    expect(String(init.body)).toContain('[null,100]');

    setGmailSyncStateForTest(PARTITION, undefined);
  });

  it('reports no source when neither the cache nor the thread list answers', async () => {
    const onSourceStatus = vi.fn();
    const { view } = fakeView(() => cacheSnapshot([], { reason: 'no-db' }));
    const fetchImpl = vi.fn(async () => new Response('', { status: 500 }));
    setGmailSyncStateForTest(PARTITION, {
      accountIndex: '0',
      headers: { 'X-Framework-Xsrf-Token': 'token' },
      capturedAt: Date.now(),
    });
    const source = createInboxSource({
      accountId: ACCOUNT,
      partition: PARTITION,
      getView: () => view,
      fetchImpl,
      onSourceStatus,
    });

    await expect(source.read(20)).resolves.toBeNull();
    expect(onSourceStatus).toHaveBeenCalledWith(ACCOUNT, false);

    setGmailSyncStateForTest(PARTITION, undefined);
  });

  it('answers nothing when the view is gone and the cache is in use', async () => {
    const fetchImpl = vi.fn();
    const source = createInboxSource({
      accountId: ACCOUNT,
      partition: PARTITION,
      getView: () => undefined,
      fetchImpl,
    });

    await expect(source.read(20)).resolves.toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
