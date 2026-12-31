import type { AccountConfig, AccountId } from '@magic-apps/core';
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const TEST_ROOT = vi.hoisted(
  () => `/tmp/magimail-account-store-class-test-${process.pid}-${Date.now()}`,
);
const LEGACY_DIR = path.join(TEST_ROOT, 'Library', 'Application Support', 'Magimail');

vi.mock('electron', async () => {
  const { makeElectronStub } = await import('../../../native-stubs.js');
  const electron = makeElectronStub();
  vi.mocked(electron.app.getPath).mockImplementation((name: string) => {
    if (name === 'userData') return LEGACY_DIR;
    throw new Error(`unexpected path in this test: ${name}`);
  });
  return electron;
});

vi.mock('../../../../src/main/native/native-widgets.js', async () => {
  const { makeWidgetsStub } = await import('../../../native-stubs.js');
  return makeWidgetsStub({ appGroupContainerPath: vi.fn(() => null) });
});

vi.mock('@magic-apps/core/logger', async () => {
  const { makeLoggerStub } = await import('../../../native-stubs.js');
  return makeLoggerStub();
});

const { AccountStore } = await import('../../../../src/main/owners/accounts/account-store.js');

const ACCOUNT_A = 'account_a' as AccountId;
const ACCOUNT_B = 'account_b' as AccountId;

const seed = (): AccountConfig[] => [
  {
    id: ACCOUNT_A,
    name: 'Personal',
    partition: 'persist:magimail_a',
    color: '#111111',
    unreadCount: 0,
  },
  {
    id: ACCOUNT_B,
    name: 'Work',
    partition: 'persist:magimail_b',
    color: '#222222',
    unreadCount: 0,
  },
];

const stored = (): AccountConfig[] =>
  JSON.parse(fs.readFileSync(path.join(LEGACY_DIR, 'accounts.json'), 'utf8'));

afterAll(() => {
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
});

beforeEach(() => {
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
});

describe('AccountStore in Magimail', () => {
  it('persists configuration changes and announces them', () => {
    const store = new AccountStore(seed());
    const changes: string[] = [];
    store.onChanged((change) => changes.push(change.type));

    store.update(ACCOUNT_A, (account) => {
      account.name = 'Home';
      account.browserProfile = 'Profile 1';
    });

    expect(store.get(ACCOUNT_A)?.name).toBe('Home');
    expect(stored()[0]).toEqual(
      expect.objectContaining({ name: 'Home', browserProfile: 'Profile 1' }),
    );
    expect(changes).toEqual(['updated']);
  });

  it('keeps unread counts in memory without announcing a configuration change', () => {
    const store = new AccountStore(seed());
    const listener = vi.fn();
    store.onChanged(listener);

    store.updateRuntime(ACCOUNT_B, (account) => {
      account.unreadCount = 12;
      account.badgeUnreadCount = 4;
    });

    expect(store.get(ACCOUNT_B)?.unreadCount).toBe(12);
    expect(store.get(ACCOUNT_B)?.badgeUnreadCount).toBe(4);
    expect(listener).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(LEGACY_DIR, 'accounts.json'))).toBe(false);
  });

  it('adds, removes and reorders accounts', () => {
    const store = new AccountStore(seed());

    store.add({
      id: 'account_c' as AccountId,
      name: 'Side',
      partition: 'persist:magimail_c',
      color: '#333333',
      unreadCount: 0,
    });
    expect(store.list().map((a) => a.id)).toEqual([ACCOUNT_A, ACCOUNT_B, 'account_c']);

    expect(store.reorder([ACCOUNT_B, ACCOUNT_A, 'account_c' as AccountId])).toBe(true);
    expect(store.list().map((a) => a.id)).toEqual([ACCOUNT_B, ACCOUNT_A, 'account_c']);
    expect(stored().map((a) => a.id)).toEqual([ACCOUNT_B, ACCOUNT_A, 'account_c']);

    expect(store.remove(ACCOUNT_A)?.id).toBe(ACCOUNT_A);
    expect(store.list().map((a) => a.id)).toEqual([ACCOUNT_B, 'account_c']);
    expect(stored().map((a) => a.id)).toEqual([ACCOUNT_B, 'account_c']);
  });

  it('saves a learned address written into the canonical list by the shared chrome', () => {
    const store = new AccountStore(seed());
    const changes: string[] = [];
    store.onChanged((change) => changes.push(change.type));

    store.list()[0].email = 'me@home.example';
    store.save(store.list());

    expect(stored()[0].email).toBe('me@home.example');
    expect(changes).toEqual(['updated']);
  });
});
