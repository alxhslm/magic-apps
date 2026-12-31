import type { AccountId } from '@magic-apps/core';
import { describe, it, expect, vi } from 'vitest';
import vm from 'node:vm';
import type { WebContentsView } from 'electron';
import {
  toThreadReference,
  buildSyncPayload,
  buildThreadListPayload,
  buildThreadRefIndex,
  lookupThreadRefs,
  syncEndpoint,
  SyncThreadActionDriver,
  DomThreadActionDriver,
  FallbackThreadActionDriver,
  createDefaultThreadActionDriver,
  refreshGmailView,
  type ThreadActionDriver,
} from '../src/thread-actions/index.js';
import { setGmailSyncStateForTest } from '../src/gmail-sync-state.js';

const PARTITION = 'persist:magimail_personal';
const THREAD_HEX = '1a00000000000002';

describe('toThreadReference', () => {
  it('converts a 16-hex Atom feed ID to decimal thread and message refs', () => {
    // Example: 0x1a00000000000002 -> 1873497444986126338
    const refs = toThreadReference('1a00000000000002');
    expect(refs).toEqual({
      threadRef: 'thread-f:1873497444986126338',
      msgRef: 'msg-f:1873497444986126338',
    });
  });

  it('handles uppercase hexadecimal IDs', () => {
    const refs = toThreadReference('1A00000000000002');
    expect(refs).toEqual({
      threadRef: 'thread-f:1873497444986126338',
      msgRef: 'msg-f:1873497444986126338',
    });
  });

  it('accepts direct decimal thread strings', () => {
    const refs = toThreadReference('1873497444986126338');
    expect(refs).toEqual({
      threadRef: 'thread-f:1873497444986126338',
      msgRef: 'msg-f:1873497444986126338',
    });
  });

  it('accepts already-formatted thread references', () => {
    const refs = toThreadReference('thread-f:1873497444986126338');
    expect(refs).toEqual({
      threadRef: 'thread-f:1873497444986126338',
      msgRef: 'msg-f:1873497444986126338',
    });
  });

  it('accepts alternative thread types like thread-a', () => {
    const refs = toThreadReference('thread-a:1873497444986126338');
    expect(refs).toEqual({
      threadRef: 'thread-a:1873497444986126338',
      msgRef: 'msg-a:1873497444986126338',
    });
  });

  it('returns null for invalid or empty IDs', () => {
    expect(toThreadReference('')).toBeNull();
    expect(toThreadReference('   ')).toBeNull();
    expect(toThreadReference('invalid-id-xyz')).toBeNull();
    expect(toThreadReference('123')).toBeNull();
  });
});

describe('buildSyncPayload', () => {
  const threadRef = 'thread-f:1873497444986126338';
  const msgRef = 'msg-f:1873497444986126338';
  const json = (action: Parameters<typeof buildSyncPayload>[0]) =>
    JSON.stringify(buildSyncPayload(action, threadRef, [msgRef]));

  it('removes the Inbox label for archive, in the slot markRead removes from', () => {
    // Command 1414 removes labels, and a removal belongs in the second slot.
    expect(json('archive')).toContain(
      `[1414,["${threadRef}",[null,null,null,null,null,null,[null,["^i"],["${msgRef}"]]]]]`,
    );
    expect(json('markRead')).toContain(
      `[1414,["${threadRef}",[null,null,null,null,null,null,[null,["^u","^us"],["${msgRef}"]]]]]`,
    );
  });

  it('adds the labels trash and mark unread carry', () => {
    expect(json('trash')).toContain(
      `[1413,["${threadRef}",[null,null,null,null,null,null,[["^k"],null,["${msgRef}"]]]]]`,
    );
    expect(json('markUnread')).toContain(
      `[1413,["${threadRef}",[null,null,null,null,null,null,[["^u"],null,["${msgRef}"]]]]]`,
    );
  });

  it('returns null for an action with no mutation', () => {
    expect(buildSyncPayload('open' as never, threadRef, [msgRef])).toBeNull();
  });
});

describe('FallbackThreadActionDriver', () => {
  const mockView = {} as unknown as WebContentsView;

  it('returns true from the sync driver and never calls the fallback', async () => {
    const mockSync: ThreadActionDriver = { perform: vi.fn().mockResolvedValue(true) };
    const mockDom: ThreadActionDriver = { perform: vi.fn().mockResolvedValue(true) };

    const fallback = new FallbackThreadActionDriver(mockSync, mockDom);
    const result = await fallback.perform(
      mockView,
      'account_personal' as AccountId,
      THREAD_HEX,
      'archive',
    );

    expect(result).toBe(true);
    expect(mockSync.perform).toHaveBeenCalledWith(
      mockView,
      'account_personal',
      THREAD_HEX,
      'archive',
    );
    expect(mockDom.perform).not.toHaveBeenCalled();
  });

  it('falls back to the DOM driver when the sync driver returns false', async () => {
    const mockSync: ThreadActionDriver = { perform: vi.fn().mockResolvedValue(false) };
    const mockDom: ThreadActionDriver = { perform: vi.fn().mockResolvedValue(true) };

    const fallback = new FallbackThreadActionDriver(mockSync, mockDom);
    const result = await fallback.perform(
      mockView,
      'account_personal' as AccountId,
      THREAD_HEX,
      'trash',
    );

    expect(result).toBe(true);
    expect(mockDom.perform).toHaveBeenCalledWith(mockView, 'account_personal', THREAD_HEX, 'trash');
  });

  it('falls back to the DOM driver when the sync driver throws', async () => {
    const mockSync: ThreadActionDriver = {
      perform: vi.fn().mockRejectedValue(new Error('Network error')),
    };
    const mockDom: ThreadActionDriver = { perform: vi.fn().mockResolvedValue(true) };

    const fallback = new FallbackThreadActionDriver(mockSync, mockDom);
    const result = await fallback.perform(
      undefined,
      'account_personal' as AccountId,
      THREAD_HEX,
      'markRead',
    );

    expect(result).toBe(true);
    expect(mockDom.perform).toHaveBeenCalledWith(
      undefined,
      'account_personal',
      THREAD_HEX,
      'markRead',
    );
  });

  it('returns false when both drivers fail', async () => {
    const mockSync: ThreadActionDriver = { perform: vi.fn().mockResolvedValue(false) };
    const mockDom: ThreadActionDriver = { perform: vi.fn().mockResolvedValue(false) };

    const fallback = new FallbackThreadActionDriver(mockSync, mockDom);
    const result = await fallback.perform(
      mockView,
      'account_personal' as AccountId,
      THREAD_HEX,
      'markUnread',
    );
    expect(result).toBe(false);
  });
});

describe('SyncThreadActionDriver', () => {
  function fakeView() {
    const scripts: string[] = [];
    const view = {
      webContents: {
        isDestroyed: () => false,
        executeJavaScript: vi.fn(async (script: string) => {
          scripts.push(script);
          return true;
        }),
      },
    } as unknown as WebContentsView;
    return { view, scripts };
  }

  it('returns false when the thread id cannot be resolved, without fetching', async () => {
    const fetchImpl = vi.fn();
    const driver = new SyncThreadActionDriver({
      getAccountContext: () => ({ partition: PARTITION }),
      fetchImpl,
    });

    const result = await driver.perform(
      undefined,
      'account_personal' as AccountId,
      'invalid',
      'archive',
    );
    expect(result).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('returns false when the account is unknown', async () => {
    const fetchImpl = vi.fn();
    const driver = new SyncThreadActionDriver({
      getAccountContext: () => undefined,
      fetchImpl,
    });

    const result = await driver.perform(
      undefined,
      'account_personal' as AccountId,
      THREAD_HEX,
      'archive',
    );
    expect(result).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('declines even with a capture when --force-dom-actions is set', async () => {
    const fetchImpl = vi.fn();
    const driver = new SyncThreadActionDriver({
      getAccountContext: () => ({ partition: PARTITION }),
      fetchImpl,
      forceDom: true,
    });

    setGmailSyncStateForTest(PARTITION, {
      accountIndex: '0',
      headers: { 'X-Framework-Xsrf-Token': 'token' },
      capturedAt: Date.now(),
    });

    const ok = await driver.perform(
      undefined,
      'account_personal' as AccountId,
      THREAD_HEX,
      'archive',
    );
    expect(ok).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();

    setGmailSyncStateForTest(PARTITION, undefined);
  });

  it('returns false when no /sync/ capture exists for the partition', async () => {
    const fetchImpl = vi.fn();
    const driver = new SyncThreadActionDriver({
      getAccountContext: () => ({ partition: PARTITION }),
      fetchImpl,
    });

    const result = await driver.perform(
      undefined,
      'account_personal' as AccountId,
      THREAD_HEX,
      'archive',
    );
    expect(result).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('posts from the main process with captured headers and no view, then refreshes', async () => {
    const fetchImpl = vi.fn(
      async (_partition: string, _url: string, _init: RequestInit) =>
        new Response('[]', { status: 200 }),
    );
    const { view, scripts } = fakeView();
    const driver = new SyncThreadActionDriver({
      getAccountContext: () => ({ partition: PARTITION }),
      existingView: () => view,
      fetchImpl,
    });

    setGmailSyncStateForTest(PARTITION, {
      accountIndex: '0',
      headers: { 'X-Framework-Xsrf-Token': 'token', Origin: 'https://mail.google.com' },
      capturedAt: Date.now(),
    });

    const ok = await driver.perform(
      undefined,
      'account_personal' as AccountId,
      THREAD_HEX,
      'archive',
    );
    expect(ok).toBe(true);

    const [partition, url, init] = fetchImpl.mock.calls[0];
    expect(partition).toBe(PARTITION);
    expect(url).toBe(syncEndpoint('0'));
    expect(init.method).toBe('POST');
    const headers = init.headers as Record<string, string>;
    expect(headers['X-Framework-Xsrf-Token']).toBe('token');
    expect(headers['Content-Type']).toBe('application/json');

    // The page re-renders only; it never makes the request, and the injected script is
    // scoped so a second press does not redeclare it.
    expect(scripts[0]).toContain('return clickRefresh()');
    expect(scripts[0]).toContain('(() => {');
    expect(scripts[0]).not.toContain('__magimailSyncHeaders');

    setGmailSyncStateForTest(PARTITION, undefined);
  });

  it('does not press a refresh when the account has no view', async () => {
    const fetchImpl = vi.fn(
      async (_partition: string, _url: string, _init: RequestInit) =>
        new Response('[]', { status: 200 }),
    );
    const driver = new SyncThreadActionDriver({
      getAccountContext: () => ({ partition: PARTITION }),
      fetchImpl,
    });

    setGmailSyncStateForTest(PARTITION, {
      accountIndex: '2',
      headers: { 'X-Framework-Xsrf-Token': 'token' },
      capturedAt: Date.now(),
    });

    const ok = await driver.perform(
      undefined,
      'account_personal' as AccountId,
      THREAD_HEX,
      'markRead',
    );
    expect(ok).toBe(true);
    expect(fetchImpl.mock.calls[0][1]).toBe(syncEndpoint('2'));

    setGmailSyncStateForTest(PARTITION, undefined);
  });

  it('uses the thread and message references the cache supplied, not ones derived from the id', async () => {
    const fetchImpl = vi.fn(
      async (_partition: string, _url: string, _init: RequestInit) =>
        new Response('[]', { status: 200 }),
    );
    const driver = new SyncThreadActionDriver({
      getAccountContext: () => ({ partition: PARTITION }),
      fetchImpl,
      resolveRefs: () => ({
        threadRef: 'thread-f:1873497444986126338',
        messageRefs: ['msg-f:1873497444986126337', 'msg-a:r7561979775658404696'],
      }),
    });

    setGmailSyncStateForTest(PARTITION, {
      accountIndex: '0',
      headers: { 'X-Framework-Xsrf-Token': 'token' },
      capturedAt: Date.now(),
    });

    const ok = await driver.perform(
      undefined,
      'account_personal' as AccountId,
      THREAD_HEX,
      'markRead',
    );
    expect(ok).toBe(true);

    const body = JSON.parse(fetchImpl.mock.calls[0][2].body as string);
    const payload = JSON.stringify(body);
    // The Atom id is a message id in another base: the thread is its own id and the
    // newest message's own reference can be opaque.
    expect(payload).toContain('"thread-f:1873497444986126338"');
    expect(payload).toContain('"msg-f:1873497444986126337"');
    expect(payload).toContain('"msg-a:r7561979775658404696"');
    expect(payload).not.toContain(THREAD_HEX);

    setGmailSyncStateForTest(PARTITION, undefined);
  });

  it('falls back to references derived from the id when no thread list names the row', async () => {
    const fetchImpl = vi.fn(
      async (_partition: string, _url: string, _init: RequestInit) =>
        new Response('[]', { status: 200 }),
    );
    const driver = new SyncThreadActionDriver({
      getAccountContext: () => ({ partition: PARTITION }),
      fetchImpl,
      resolveRefs: () => ({}),
    });

    setGmailSyncStateForTest(PARTITION, {
      accountIndex: '0',
      headers: { 'X-Framework-Xsrf-Token': 'token' },
      capturedAt: Date.now(),
    });

    const ok = await driver.perform(
      undefined,
      'account_personal' as AccountId,
      THREAD_HEX,
      'markRead',
    );
    expect(ok).toBe(true);
    // The first call asks Gmail's thread list; the second is the write itself.
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const payload = JSON.stringify(JSON.parse(fetchImpl.mock.calls[1][2].body as string));
    expect(payload).toContain('thread-f:');

    setGmailSyncStateForTest(PARTITION, undefined);
  });

  it('resolves a row with no cache refs from the thread list and names every message', async () => {
    const listBody = JSON.stringify([
      [
        [
          'thread-f:1873497444986126338',
          null,
          [
            [
              'Subject',
              null,
              0,
              'thread-f:1873497444986126338',
              [
                ['msg-f:1873497444986126337', ['x']],
                ['msg-f:1873497444986126338', ['x']],
              ],
              null,
              '1a00000000000002',
            ],
          ],
        ],
      ],
    ]);
    const fetchImpl = vi.fn(
      async (_partition: string, _url: string, init: RequestInit) =>
        new Response(String(init.body).includes('"^u"') ? '[]' : listBody, { status: 200 }),
    );
    const driver = new SyncThreadActionDriver({
      getAccountContext: () => ({ partition: PARTITION }),
      fetchImpl,
      resolveRefs: () => ({}),
    });

    setGmailSyncStateForTest(PARTITION, {
      accountIndex: '0',
      headers: { 'X-Framework-Xsrf-Token': 'token' },
      capturedAt: Date.now(),
    });

    const ok = await driver.perform(
      undefined,
      'account_personal' as AccountId,
      '1a00000000000002',
      'markRead',
    );
    expect(ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    const write = JSON.stringify(JSON.parse(fetchImpl.mock.calls[1][2].body as string));
    expect(write).toContain('"thread-f:1873497444986126338"');
    expect(write).toContain('"msg-f:1873497444986126337"');
    expect(write).toContain('"msg-f:1873497444986126338"');

    // A second triage on the same row reuses the list rather than asking again.
    const again = await driver.perform(
      undefined,
      'account_personal' as AccountId,
      '1a00000000000002',
      'markUnread',
    );
    expect(again).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(3);

    setGmailSyncStateForTest(PARTITION, undefined);
  });

  it('returns false when the direct write is refused, so the DOM driver can act', async () => {
    const fetchImpl = vi.fn(async () => new Response('["er","x"]', { status: 403 }));
    const driver = new SyncThreadActionDriver({
      getAccountContext: () => ({ partition: PARTITION }),
      fetchImpl,
    });

    setGmailSyncStateForTest(PARTITION, {
      accountIndex: '0',
      headers: { 'X-Framework-Xsrf-Token': 'stale' },
      capturedAt: Date.now(),
    });

    const ok = await driver.perform(
      undefined,
      'account_personal' as AccountId,
      THREAD_HEX,
      'archive',
    );
    expect(ok).toBe(false);

    setGmailSyncStateForTest(PARTITION, undefined);
  });
});

describe('the thread-list query', () => {
  const listBody = JSON.stringify([
    [
      [
        'thread-f:1873497444986126338',
        null,
        [
          [
            'Subject',
            null,
            0,
            'thread-f:1873497444986126338',
            [
              ['msg-f:1873497444986126337', ['x']],
              ['msg-a:r7561979775658404696', ['x']],
              ['msg-a:bump:1873497444986126338', ['x']],
            ],
            null,
            '1a00000000000002',
          ],
        ],
      ],
    ],
  ]);

  it('asks for Inbox threads with their messages', () => {
    const payload = JSON.stringify(buildThreadListPayload(1_700_000_000_000));
    expect(payload).toContain('[1,null,null,0]');
    expect(payload).toContain('1,1700000000000,0');
  });

  it('indexes a thread by its thread ref, message refs and hex id', () => {
    const index = buildThreadRefIndex(listBody);
    const expected = {
      threadRef: 'thread-f:1873497444986126338',
      messageRefs: [
        'msg-f:1873497444986126337',
        'msg-a:r7561979775658404696',
        'msg-a:bump:1873497444986126338',
      ],
    };
    for (const id of [
      'thread-f:1873497444986126338',
      'msg-f:1873497444986126337',
      '1a00000000000002',
    ]) {
      expect(lookupThreadRefs(index, id), id).toMatchObject({
        threadRef: expected.threadRef,
      });
      expect(lookupThreadRefs(index, id)?.messageRefs.slice(0, 2)).toEqual(
        expected.messageRefs.slice(0, 2),
      );
    }
  });

  it('returns an empty index for an answer that is not the thread list', () => {
    expect(buildThreadRefIndex('[]').size).toBe(0);
    expect(buildThreadRefIndex('not json').size).toBe(0);
  });
});

describe('createDefaultThreadActionDriver factory', () => {
  it('returns a FallbackThreadActionDriver instance', () => {
    const driver = createDefaultThreadActionDriver(
      { wake: async () => undefined },
      { getAccountContext: () => undefined },
    );
    expect(driver).toBeInstanceOf(FallbackThreadActionDriver);
  });
});

describe('DomThreadActionDriver', () => {
  function createDriverView(options: {
    initialUrl?: string;
    initialTitle?: string;
    routeGuardAllows?: boolean;
  }) {
    let url = options.initialUrl ?? 'https://mail.google.com/mail/u/0/#inbox';
    let title = options.initialTitle ?? 'Inbox';
    const scripts: string[] = [];
    const executeJavaScript = vi.fn(async (script: string) => {
      scripts.push(script);
      if (script.includes('__magimailPrevHash = location.hash')) {
        if (options.routeGuardAllows === false) return false;
        url = 'https://mail.google.com/mail/u/0/#inbox/FMfcgzGcanonicalThread001';
        title = 'Target Subject - user@example.com - Gmail';
        return '';
      }
      if (script.includes("label: 'thread-route'")) {
        return title;
      }
      if (script.includes("label: 'thread-dom'")) {
        return true;
      }
      if (script.includes("label: 'thread-control'")) {
        return { ok: true, reason: 'confirmed', selector: 'act=7', elapsedMs: 12 };
      }
      if (script.includes('__magimailPrevHash')) {
        url = options.initialUrl ?? 'https://mail.google.com/mail/u/0/#inbox';
        return undefined;
      }
      return false;
    });

    const view = {
      webContents: {
        isDestroyed: () => false,
        getURL: () => url,
        getTitle: () => title,
        executeJavaScript,
      },
    } as unknown as WebContentsView;

    return { view, scripts, executeJavaScript, getUrl: () => url };
  }

  it('returns false when wake yields no view', async () => {
    const driver = new DomThreadActionDriver({
      wake: async () => undefined,
    });
    await expect(
      driver.perform(undefined, 'account_personal' as AccountId, THREAD_HEX, 'archive'),
    ).resolves.toBe(false);
  });

  it('routes to the thread, waits for thread-dom without thread-settle, clicks, and restores', async () => {
    const { view, scripts, getUrl } = createDriverView({});
    const release = vi.fn();
    const driver = new DomThreadActionDriver({
      wake: async () => ({ view, release }),
    });

    const ok = await driver.perform(
      undefined,
      'account_personal' as AccountId,
      THREAD_HEX,
      'archive',
    );

    expect(ok).toBe(true);
    expect(release).toHaveBeenCalledTimes(1);
    expect(scripts.some((s) => s.includes("label: 'thread-dom'"))).toBe(true);
    expect(scripts.some((s) => s.includes("label: 'thread-settle'"))).toBe(false);
    expect(scripts.some((s) => s.includes("label: 'thread-control'"))).toBe(true);
    expect(scripts.some((s) => s.includes('delete window.__magimailPrevHash'))).toBe(true);
    expect(getUrl()).toBe('https://mail.google.com/mail/u/0/#inbox');
  });

  it('clicks directly without routing or restoring when already showing the thread', async () => {
    const { view, scripts } = createDriverView({
      initialUrl: `https://mail.google.com/mail/u/0/#inbox/${THREAD_HEX}`,
    });
    const driver = new DomThreadActionDriver({
      wake: async () => ({ view, release: vi.fn() }),
    });

    expect(
      await driver.perform(undefined, 'account_personal' as AccountId, THREAD_HEX, 'markRead'),
    ).toBe(true);
    expect(scripts).toHaveLength(0);

    expect(
      await driver.perform(undefined, 'account_personal' as AccountId, THREAD_HEX, 'trash'),
    ).toBe(true);
    expect(scripts.some((s) => s.includes("label: 'thread-route'"))).toBe(false);
    expect(scripts.some((s) => s.includes("label: 'thread-control'"))).toBe(true);
    expect(scripts.some((s) => s.includes('delete window.__magimailPrevHash'))).toBe(false);
  });

  it('holds the action and restores route when the editor guard refuses routing', async () => {
    const { view, scripts } = createDriverView({ routeGuardAllows: false });
    const onActionHeld = vi.fn();
    const release = vi.fn();
    const driver = new DomThreadActionDriver({
      wake: async () => ({ view, release }),
      onActionHeld,
    });

    const ok = await driver.perform(
      undefined,
      'account_personal' as AccountId,
      THREAD_HEX,
      'archive',
    );

    expect(ok).toBe(false);
    expect(onActionHeld).toHaveBeenCalledWith('account_personal', THREAD_HEX, 'archive');
    expect(scripts.some((s) => s.includes('delete window.__magimailPrevHash'))).toBe(true);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('returns false when thread-dom times out instead of clicking or marking read', async () => {
    let url = 'https://mail.google.com/mail/u/0/#inbox';
    let title = 'Inbox';
    const scripts: string[] = [];
    const view = {
      webContents: {
        isDestroyed: () => false,
        getURL: () => url,
        getTitle: () => title,
        executeJavaScript: vi.fn(async (script: string) => {
          scripts.push(script);
          if (script.includes('__magimailPrevHash = location.hash')) {
            url = 'https://mail.google.com/mail/u/0/#inbox/FMfcgzGcanonicalThread001';
            title = 'Target Subject';
            return '';
          }
          if (script.includes("label: 'thread-route'")) return title;
          if (script.includes("label: 'thread-dom'")) return false;
          return undefined;
        }),
      },
    } as unknown as WebContentsView;

    const onActionHeld = vi.fn();
    const driver = new DomThreadActionDriver({
      wake: async () => ({ view, release: vi.fn() }),
      onActionHeld,
    });

    const ok = await driver.perform(
      undefined,
      'account_personal' as AccountId,
      THREAD_HEX,
      'archive',
    );

    expect(ok).toBe(false);
    expect(onActionHeld).toHaveBeenCalledWith('account_personal', THREAD_HEX, 'archive');
    expect(scripts.some((s) => s.includes("label: 'thread-control'"))).toBe(false);
  });

  it('evaluates the injected thread-dom check in a VM context and ignores inbox list rows', async () => {
    let capturedDomScript = '';
    const view = {
      webContents: {
        isDestroyed: () => false,
        getURL: () => 'https://mail.google.com/mail/u/0/#inbox/FMfcgzGcanonicalThread001',
        getTitle: () => 'Target Subject',
        executeJavaScript: vi.fn(async (script: string) => {
          if (script.includes('__magimailPrevHash = location.hash')) return '';
          if (script.includes("label: 'thread-route'")) return 'Target Subject';
          if (script.includes("label: 'thread-dom'")) {
            capturedDomScript = script;
            return true;
          }
          if (script.includes("label: 'thread-control'")) return { ok: true };
          return undefined;
        }),
      },
    } as unknown as WebContentsView;

    const driver = new DomThreadActionDriver({
      wake: async () => ({ view, release: vi.fn() }),
    });
    await driver.perform(undefined, 'account_personal' as AccountId, THREAD_HEX, 'markRead');

    expect(capturedDomScript).not.toBe('');

    const listeners: Array<() => void> = [];
    let threadMounted = false;
    const inboxRowNode = {
      getAttribute: (name: string) => (name === 'data-legacy-thread-id' ? THREAD_HEX : null),
      checkVisibility: () => true,
    };
    const h2Node = {
      getAttribute: (name: string) => (name === 'data-thread-perm-id' ? 'thread-f:123' : null),
      checkVisibility: () => true,
    };
    const doc = {
      body: {},
      querySelector: (selector: string) => {
        if (!threadMounted) {
          if (selector.includes(THREAD_HEX) && !selector.includes('h2')) return inboxRowNode;
          return null;
        }
        if (selector.includes('h2[data-thread-perm-id]') || selector.includes('h2')) {
          return h2Node;
        }
        return null;
      },
      querySelectorAll: (selector: string) => {
        if (!threadMounted) {
          // Simulate an inbox row carrying data-legacy-thread-id, with no h2 heading yet.
          return selector.includes(THREAD_HEX) && !selector.includes('h2') ? [inboxRowNode] : [];
        }
        if (selector.includes('h2')) return [h2Node];
        return [];
      },
    };
    class MockMutationObserver {
      constructor(private cb: () => void) {}
      observe() {
        listeners.push(this.cb);
      }
      disconnect() {}
    }

    const resultPromise = vm.runInNewContext(capturedDomScript, {
      document: doc,
      window: {},
      Date,
      setTimeout,
      clearTimeout,
      Promise,
      Array,
      TypeError,
      MutationObserver: MockMutationObserver,
      MouseEvent: class {},
      console: { debug: () => {}, warn: () => {}, error: () => {} },
    }) as Promise<boolean>;

    let settled = false;
    void resultPromise.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    threadMounted = true;
    for (const cb of listeners) cb();
    await expect(resultPromise).resolves.toBe(true);
  });

  it('passes the direct thread initialUrl when waking an account for triage', async () => {
    const { view } = createDriverView({
      initialUrl: `https://mail.google.com/mail/u/0/#inbox/${THREAD_HEX}`,
    });
    const wake = vi.fn(async () => ({ view, release: vi.fn() }));
    const driver = new DomThreadActionDriver({ wake });

    const ok = await driver.perform(
      undefined,
      'account_personal' as AccountId,
      THREAD_HEX,
      'markRead',
    );
    expect(ok).toBe(true);
    expect(wake).toHaveBeenCalledWith('account_personal', {
      initialUrl: `https://mail.google.com/mail/u/0/#inbox/${THREAD_HEX}`,
    });
  });
});

describe('refreshGmailView', () => {
  /** A view whose page offers, or refuses, the refresh control and records reloads. */
  function refreshableView() {
    const loads: string[] = [];
    const wc = {
      isDestroyed: () => false,
      isLoading: () => false,
      getURL: () => 'https://mail.google.com/mail/u/0/#inbox',
      loadURL: vi.fn(async (url: string) => {
        loads.push(url);
      }),
      executeJavaScript: vi.fn(async () => true),
    };
    return { view: { webContents: wc } as unknown as WebContentsView, loads, wc };
  }

  const noBusy = async (): Promise<boolean | undefined> => false;

  it('presses the control once and never reloads when the list re-renders', async () => {
    const { view, loads } = refreshableView();
    const outcome = await refreshGmailView(view, { press: async () => true, holdsWork: noBusy });

    expect(outcome).toBe('press');
    expect(loads).toEqual([]);
  });

  it('retries the press before giving up, and takes a later success', async () => {
    const { view, loads } = refreshableView();
    let attempts = 0;
    const outcome = await refreshGmailView(view, {
      press: async () => {
        attempts += 1;
        return attempts >= 2;
      },
      waitMs: 1000,
      retryMs: 1,
      holdsWork: noBusy,
    });

    expect(outcome).toBe('press');
    expect(attempts).toBe(2);
    expect(loads).toEqual([]);
  });

  it('reloads the URL it is on when no control ever appears', async () => {
    const { view, loads } = refreshableView();
    // The reload presses the control again once the page has settled, which is the call
    // after the loads, so the press answers false until then.
    const outcome = await refreshGmailView(view, {
      press: async () => false,
      waitMs: 2,
      retryMs: 1,
      holdsWork: noBusy,
    });

    expect(outcome).toBe('reload');
    expect(loads).toEqual(['https://mail.google.com/mail/u/0/#inbox']);
  });

  it('leaves a page holding a draft alone rather than reloading it', async () => {
    const { view, loads } = refreshableView();
    const outcome = await refreshGmailView(view, {
      press: async () => false,
      waitMs: 2,
      retryMs: 1,
      holdsWork: async () => true,
    });

    expect(outcome).toBe('held');
    expect(loads).toEqual([]);
  });

  it('treats a page that cannot answer the busy question as busy', async () => {
    const { view, loads } = refreshableView();
    view.webContents.executeJavaScript = vi.fn(async () => {
      throw new Error('renderer gone');
    });

    const outcome = await refreshGmailView(view, {
      press: async () => false,
      waitMs: 2,
      retryMs: 1,
    });

    expect(outcome).toBe('held');
    expect(loads).toEqual([]);
  });

  it('stops retrying when the deadline passes, however fast the press answers', async () => {
    const { view, loads } = refreshableView();
    let attempts = 0;
    const outcome = await refreshGmailView(view, {
      press: async () => {
        attempts += 1;
        return false;
      },
      waitMs: 25,
      retryMs: 5,
      holdsWork: noBusy,
    });

    expect(outcome).toBe('reload');
    expect(attempts).toBeGreaterThan(1);
    expect(attempts).toBeLessThan(10);
    expect(loads).toEqual(['https://mail.google.com/mail/u/0/#inbox']);
  });

  it('presses again once the reloaded page settles', async () => {
    const { view, wc } = refreshableView();
    const presses: number[] = [];
    let settled = false;
    const load = wc.loadURL;
    wc.loadURL = vi.fn(async (url: string) => {
      await load(url);
      settled = true;
    });
    const outcome = await refreshGmailView(view, {
      press: async () => {
        presses.push(settled ? 1 : 0);
        return settled;
      },
      waitMs: 2,
      retryMs: 1,
      holdsWork: noBusy,
    });

    expect(outcome).toBe('reload');
    // The last press is the one after the load, which is the only one that can succeed.
    expect(presses[presses.length - 1]).toBe(1);
  });

  it('reports nothing to do when the view is already gone', async () => {
    const { view, wc } = refreshableView();
    wc.isDestroyed = () => true;

    expect(await refreshGmailView(view)).toBe('none');
  });
});
