import type { AccountId } from '@magic-apps/core';
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { CalendarAccount } from '../../../../src/main/owners/accounts/accounts.js';

const TEST_ROOT = vi.hoisted(() => `/tmp/magical-account-store-test-${process.pid}-${Date.now()}`);
const LEGACY_DIR = path.join(TEST_ROOT, 'Library', 'Application Support', 'Magical');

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

const { AccountStore } = await import('../../../../src/main/owners/accounts/account-store.js');

const ACCOUNT_A = 'account_a' as AccountId;
const ACCOUNT_B = 'account_b' as AccountId;

const seed = (): CalendarAccount[] => [
  { id: ACCOUNT_A, name: 'Personal', partition: 'persist:magical_a', color: '#111111' },
  { id: ACCOUNT_B, name: 'Work', partition: 'persist:magical_b', color: '#222222' },
];

const stored = (): CalendarAccount[] =>
  JSON.parse(fs.readFileSync(path.join(LEGACY_DIR, 'accounts.json'), 'utf8'));

afterAll(() => {
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
});

beforeEach(() => {
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
});

describe('AccountStore in Magical', () => {
  it('persists and announces an added account', () => {
    const store = new AccountStore(seed());
    const changes: string[] = [];
    store.onChanged((change) => changes.push(change.type));

    store.add({
      id: 'account_c' as AccountId,
      name: 'Side',
      partition: 'persist:magical_c',
      color: '#333333',
    });

    expect(store.list().map((a) => a.id)).toEqual([ACCOUNT_A, ACCOUNT_B, 'account_c']);
    expect(stored().map((a) => a.id)).toEqual([ACCOUNT_A, ACCOUNT_B, 'account_c']);
    expect(changes).toEqual(['added']);
  });

  it('persists updates and carries the id that changed', () => {
    const store = new AccountStore(seed());
    const updates: { type: string; accountId?: AccountId }[] = [];
    store.onChanged((change) => {
      if (change.type === 'updated')
        updates.push({ type: change.type, accountId: change.accountId });
    });

    store.update(ACCOUNT_B, (account) => {
      account.name = 'Work Mail';
      account.email = 'me@work.example';
    });

    expect(store.get(ACCOUNT_B)?.name).toBe('Work Mail');
    expect(stored().find((a) => a.id === ACCOUNT_B)?.email).toBe('me@work.example');
    expect(updates).toEqual([{ type: 'updated', accountId: ACCOUNT_B }]);
  });

  it('removes an account and announces the record that went', () => {
    const store = new AccountStore(seed());
    const removed: AccountId[] = [];
    store.onChanged((change) => {
      if (change.type === 'removed') removed.push(change.account.id);
    });

    expect(store.remove(ACCOUNT_B)?.id).toBe(ACCOUNT_B);

    expect(store.list().map((a) => a.id)).toEqual([ACCOUNT_A]);
    expect(stored().map((a) => a.id)).toEqual([ACCOUNT_A]);
    expect(removed).toEqual([ACCOUNT_B]);
  });

  it('reorders only a complete list of configured accounts', () => {
    const store = new AccountStore(seed());
    const changes: string[] = [];
    store.onChanged((change) => changes.push(change.type));

    expect(store.reorder([ACCOUNT_A])).toBe(false);
    expect(store.list().map((a) => a.id)).toEqual([ACCOUNT_A, ACCOUNT_B]);
    expect(changes).toEqual([]);

    expect(store.reorder([ACCOUNT_B, ACCOUNT_A])).toBe(true);
    expect(store.list().map((a) => a.id)).toEqual([ACCOUNT_B, ACCOUNT_A]);
    expect(stored().map((a) => a.id)).toEqual([ACCOUNT_B, ACCOUNT_A]);
    expect(changes).toEqual(['reordered']);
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

  it('stops announcing changes once a listener unsubscribes', () => {
    const store = new AccountStore(seed());
    const listener = vi.fn();
    const unsubscribe = store.onChanged(listener);

    store.update(ACCOUNT_A, (account) => {
      account.color = '#ffffff';
    });
    unsubscribe();
    store.update(ACCOUNT_A, (account) => {
      account.color = '#000000';
    });

    expect(listener).toHaveBeenCalledTimes(1);
  });
});
