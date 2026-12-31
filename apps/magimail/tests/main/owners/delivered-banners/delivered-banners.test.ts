import { describe, it, expect, vi, beforeEach, afterAll, beforeAll } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { configureSecretFiles, readSecretFile, resetSecretFiles } from '@magic-apps/core';
import {
  MAX_DELIVERED_BANNERS,
  forgetDeliveredBanners,
  reconcileDeliveredBannersWithCache,
  reconcileDeliveredBannersWithFeed,
  sweepOrphanedDeliveredBanners,
  trackDeliveredBanners,
  withdrawDeliveredBannersForThread,
} from '../../../../src/main/owners/delivered-banners/delivered-banners.js';

const TEST_USER_DATA = vi.hoisted(
  () => `/tmp/magimail-delivered-banners-test-${process.pid}-${Date.now()}`,
);
const KEY = Buffer.alloc(32, 7);

vi.mock('electron', async () => {
  const { makeElectronStub } = await import('../../../native-stubs.js');
  const electron = makeElectronStub();
  vi.mocked(electron.app.getPath).mockImplementation(() => TEST_USER_DATA);
  return electron;
});

vi.mock('@magic-apps/core/notifications', () => ({
  withdrawNotifications: vi.fn(),
}));

vi.mock('@magic-apps/core/logger', async () => {
  const { makeLoggerStub } = await import('../../../native-stubs.js');
  return makeLoggerStub();
});

const { withdrawNotifications } = await import('@magic-apps/core/notifications');

beforeAll(() => {
  configureSecretFiles({
    isPackaged: true,
    fetchKey: () => KEY,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });
});

afterAll(() => {
  resetSecretFiles();
  fs.rmSync(TEST_USER_DATA, { recursive: true, force: true });
});

beforeEach(() => {
  vi.clearAllMocks();
  fs.rmSync(TEST_USER_DATA, { recursive: true, force: true });
});

describe('delivered banner bookkeeping', () => {
  it('records a posted banner and takes it back by message id', () => {
    trackDeliveredBanners('acc', [{ id: '1873497444986126337', threadId: '1a00000000000001' }]);

    expect(withdrawNotifications).not.toHaveBeenCalled();
    expect(withdrawDeliveredBannersForThread('acc', ['1873497444986126337'])).toEqual([
      'magimail.1873497444986126337',
    ]);
    expect(withdrawNotifications).toHaveBeenCalledWith(['magimail.1873497444986126337']);

    // A withdrawn banner is forgotten, so a later event has nothing to take back.
    expect(withdrawDeliveredBannersForThread('acc', ['1873497444986126337'])).toEqual([]);
    expect(withdrawNotifications).toHaveBeenCalledTimes(1);
  });

  it('matches the same message however its id was spelled', () => {
    const messageId = '1873497444986126338';
    const hexId = '1a00000000000002';

    for (const identifier of [messageId, hexId, hexId.toUpperCase(), `thread-f:${messageId}`]) {
      trackDeliveredBanners('acc', [{ id: messageId, threadId: hexId }]);
      expect(withdrawDeliveredBannersForThread('acc', [identifier])).toEqual([
        `magimail.${messageId}`,
      ]);
    }
  });

  it('clears every banner associated with the affected thread', () => {
    trackDeliveredBanners('acc', [
      { id: 'msg-1', threadId: '1a00000000000003' },
      { id: 'msg-2', threadId: '1a00000000000003' },
      { id: 'msg-3', threadId: '1a00000000000004' },
    ]);

    expect(withdrawDeliveredBannersForThread('acc', ['1a00000000000003'])).toEqual([
      'magimail.msg-1',
      'magimail.msg-2',
    ]);
    expect(withdrawNotifications).toHaveBeenCalledWith(['magimail.msg-1', 'magimail.msg-2']);
  });

  it('accepts a canonical thread id alongside the legacy ids an open thread carries', () => {
    trackDeliveredBanners('acc', [{ id: 'msg-legacy', threadId: '1a00000000000005' }]);

    expect(
      withdrawDeliveredBannersForThread('acc', ['FMfcgzGxT123456789', '1a00000000000005']),
    ).toEqual(['magimail.msg-legacy']);
  });

  it('keeps a bounded, sealed record across a process restart', () => {
    const bulk = Array.from({ length: MAX_DELIVERED_BANNERS + 3 }, (_, index) => ({
      id: `bulk-${index}`,
      threadId: `thread-${index}`,
    }));
    trackDeliveredBanners('acc', bulk);

    const stored = readSecretFile<{ banners: Array<{ messageId: string }> }>(
      path.join(TEST_USER_DATA, 'delivered-banners', 'acc.json'),
    );
    expect(stored?.banners).toHaveLength(MAX_DELIVERED_BANNERS);
    expect(stored?.banners[0].messageId).toBe('bulk-3');
    // Sealed under the key rather than plaintext JSON: an id is still mail data.
    const bytes = fs.readFileSync(path.join(TEST_USER_DATA, 'delivered-banners', 'acc.json'));
    expect(bytes.subarray(0, 6).toString('ascii')).toBe('MAGBOX');
    expect(bytes.toString('utf8')).not.toContain('bulk-3');

    // Reading the file again is the restart path: nothing is held in memory.
    expect(withdrawDeliveredBannersForThread('acc', ['bulk-0'])).toEqual([]);
    expect(withdrawDeliveredBannersForThread('acc', ['bulk-502'])).toEqual(['magimail.bulk-502']);
  });
});

describe('reconciling delivered banners', () => {
  it('retires banners a complete feed no longer lists', () => {
    trackDeliveredBanners('acc', [
      { id: 'still-unread', threadId: 'thread-a' },
      { id: 'read-while-closed', threadId: 'thread-b' },
    ]);

    expect(
      reconcileDeliveredBannersWithFeed(
        'acc',
        [{ id: 'still-unread', threadId: 'thread-a' }],
        true,
      ),
    ).toEqual(['magimail.read-while-closed']);
    expect(withdrawNotifications).toHaveBeenCalledWith(['magimail.read-while-closed']);
  });

  it('does not treat a truncated feed as proof a banner is stale', () => {
    trackDeliveredBanners('acc', [{ id: 'beyond-window', threadId: 'thread-c' }]);

    expect(reconcileDeliveredBannersWithFeed('acc', [], false)).toEqual([]);
    expect(withdrawNotifications).not.toHaveBeenCalled();
  });

  it('retires banners whose cache row says read, and keeps the rest', () => {
    trackDeliveredBanners('acc', [
      { id: 'msg-read', threadId: 'thread-read' },
      { id: 'msg-unread', threadId: 'thread-unread' },
      { id: 'msg-missing', threadId: 'thread-missing' },
    ]);

    expect(
      reconcileDeliveredBannersWithCache('acc', [
        { id: 'msg-read', threadId: 'thread-read', unread: false },
        { id: 'msg-unread', threadId: 'thread-unread', unread: true },
      ]),
    ).toEqual(['magimail.msg-read']);
    expect(withdrawDeliveredBannersForThread('acc', ['msg-unread'])).toEqual([
      'magimail.msg-unread',
    ]);
    expect(withdrawDeliveredBannersForThread('acc', ['msg-missing'])).toEqual([
      'magimail.msg-missing',
    ]);
  });
});

describe('forgetting delivered banners', () => {
  it('withdraws an account’s banners when it is removed and sweeps orphans', () => {
    trackDeliveredBanners('removed-acc', [{ id: 'msg-remove', threadId: 'thread-remove' }]);
    trackDeliveredBanners('orphan-acc', [{ id: 'msg-orphan', threadId: 'thread-orphan' }]);
    trackDeliveredBanners('kept-acc', [{ id: 'msg-keep', threadId: 'thread-keep' }]);

    forgetDeliveredBanners('removed-acc');
    expect(withdrawNotifications).toHaveBeenCalledWith(['magimail.msg-remove']);
    expect(fs.existsSync(path.join(TEST_USER_DATA, 'delivered-banners', 'removed-acc.json'))).toBe(
      false,
    );

    vi.mocked(withdrawNotifications).mockClear();
    sweepOrphanedDeliveredBanners(['kept-acc']);
    expect(withdrawNotifications).toHaveBeenCalledWith(['magimail.msg-orphan']);
    expect(fs.existsSync(path.join(TEST_USER_DATA, 'delivered-banners', 'orphan-acc.json'))).toBe(
      false,
    );
    expect(fs.existsSync(path.join(TEST_USER_DATA, 'delivered-banners', 'kept-acc.json'))).toBe(
      true,
    );
  });
});
