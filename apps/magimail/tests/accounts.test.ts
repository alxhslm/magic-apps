import type { AccountId } from '@magic-apps/core';
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import {
  ACCOUNT_COLORS,
  loadAccounts,
  saveAccounts,
  createNewAccount,
  nextAccountColor,
} from '../src/account-store.js';
import { appGroupContainerPath } from '../src/native-widgets.js';

vi.mock('electron', async () => {
  const { makeElectronStub } = await import('./native-stubs.js');
  return makeElectronStub();
});

vi.mock('../src/native-widgets.js', async () => {
  const { makeWidgetsStub } = await import('./native-stubs.js');
  return makeWidgetsStub({ appGroupContainerPath: vi.fn() });
});

vi.mock('@magic-apps/core/logger', async () => {
  const { makeLoggerStub } = await import('./native-stubs.js');
  return makeLoggerStub();
});

const TEST_ROOT = vi.hoisted(() => `/tmp/magimail-account-store-test-${process.pid}-${Date.now()}`);
const LEGACY_DIR = `${TEST_ROOT}/Library/Application Support/Magimail`;
const GROUP_DIR = `${TEST_ROOT}/Library/Group Containers/TEAM1234.group.com.alexhaslam.magimail`;

const ACCOUNTS = [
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
];

afterAll(() => {
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
});

beforeEach(() => {
  vi.clearAllMocks();
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  vi.mocked(app.getPath).mockImplementation((name) => {
    if (name === 'userData') return LEGACY_DIR;
    throw new Error(`unexpected path in this test: ${name}`);
  });
});

function writeAccounts(dir: string, accounts: unknown[]): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'accounts.json'), JSON.stringify(accounts));
}

function readAccounts(dir: string): unknown {
  return JSON.parse(fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8'));
}

describe('loadAccounts', () => {
  it('returns the legacy file when no App Group container exists', () => {
    vi.mocked(appGroupContainerPath).mockReturnValue(null);
    writeAccounts(LEGACY_DIR, ACCOUNTS);

    expect(loadAccounts()).toEqual(ACCOUNTS);
  });

  it('reports no accounts when there is no file anywhere', () => {
    vi.mocked(appGroupContainerPath).mockReturnValue(null);

    expect(loadAccounts()).toEqual([]);
  });

  it('reports no accounts when the file is unreadable', () => {
    vi.mocked(appGroupContainerPath).mockReturnValue(null);
    fs.mkdirSync(LEGACY_DIR, { recursive: true });
    fs.writeFileSync(path.join(LEGACY_DIR, 'accounts.json'), 'not json');

    expect(loadAccounts()).toEqual([]);
  });

  it('keeps an entry missing only its display fields, so its session is not orphaned', () => {
    vi.mocked(appGroupContainerPath).mockReturnValue(null);
    writeAccounts(LEGACY_DIR, [{ id: 'acc' as AccountId, partition: 'persist:magimail_acc' }]);

    const accounts = loadAccounts();
    expect(accounts.map((a) => a.id)).toEqual(['acc']);
    expect(accounts[0].name).toBe('acc');
  });

  it('drops an entry that has no account id instead of keeping a nameless account', () => {
    vi.mocked(appGroupContainerPath).mockReturnValue(null);
    writeAccounts(LEGACY_DIR, [
      { name: 'Work', partition: 'persist:magimail_work', color: '#3b82f6', unreadCount: 0 },
      ACCOUNTS[0],
    ]);

    expect(loadAccounts().map((a) => a.id)).toEqual([ACCOUNTS[0].id]);
  });

  it('prefers the App Group file over the legacy one', () => {
    vi.mocked(appGroupContainerPath).mockReturnValue(GROUP_DIR);
    writeAccounts(GROUP_DIR, ACCOUNTS);
    writeAccounts(LEGACY_DIR, [{ ...ACCOUNTS[0], id: 'account_legacy' }]);

    expect(loadAccounts()).toEqual(ACCOUNTS);
  });

  it('strips legacy counts from a group file that still carries them', () => {
    vi.mocked(appGroupContainerPath).mockReturnValue(GROUP_DIR);
    const withCounts = ACCOUNTS.map((account) => ({
      ...account,
      unreadCount: 5,
      badgeUnreadCount: 2,
    }));
    writeAccounts(GROUP_DIR, withCounts);

    expect(loadAccounts()).toEqual(withCounts);
    // A file written before the counts moved to `unread-count-store` is rewritten
    // once, so no plaintext copy of a count survives in the shared file.
    expect(readAccounts(GROUP_DIR)).toEqual(
      withCounts.map(({ unreadCount: _u, badgeUnreadCount: _b, ...rest }) => rest),
    );
  });

  it('migrates a legacy file into the App Group on first run', () => {
    vi.mocked(appGroupContainerPath).mockReturnValue(GROUP_DIR);
    // The group container exists on a real install; loadAccounts writes into it.
    fs.mkdirSync(GROUP_DIR, { recursive: true });
    writeAccounts(LEGACY_DIR, ACCOUNTS);

    expect(loadAccounts()).toEqual(ACCOUNTS);
    expect(readAccounts(GROUP_DIR)).toEqual(ACCOUNTS.map(({ unreadCount: _u, ...rest }) => rest));
  });

  it('uses the App Group path when the group container is reachable', () => {
    vi.mocked(appGroupContainerPath).mockReturnValue(GROUP_DIR);
    writeAccounts(GROUP_DIR, ACCOUNTS);

    expect(app.getPath).not.toHaveBeenCalled();
    expect(loadAccounts()).toEqual(ACCOUNTS);
  });
});

describe('saveAccounts', () => {
  it('writes the account list without the unread counts', () => {
    vi.mocked(appGroupContainerPath).mockReturnValue(GROUP_DIR);
    const withCounts = ACCOUNTS.map((account) => ({
      ...account,
      unreadCount: 7,
      badgeUnreadCount: 4,
    }));

    saveAccounts(withCounts);

    // The shared file the App Intents extension reads carries the account list and
    // nothing else; the sealed counts stay in unread-count-store.
    expect(readAccounts(GROUP_DIR)).toEqual(
      withCounts.map(({ unreadCount: _u, badgeUnreadCount: _b, ...rest }) => rest),
    );
  });
});

describe('nextAccountColor', () => {
  it('hands out the first colour no existing account uses', () => {
    expect(nextAccountColor([])).toBe(ACCOUNT_COLORS[0]);
    expect(nextAccountColor([{ color: ACCOUNT_COLORS[0] }])).toBe(ACCOUNT_COLORS[1]);
  });

  it('wraps the palette rather than running out', () => {
    const all = ACCOUNT_COLORS.map((color) => ({ color }));
    expect(nextAccountColor(all)).toBe(ACCOUNT_COLORS[0]);
  });
});

describe('createNewAccount', () => {
  it('mints a new account with its own partition and zero unread', () => {
    const created = createNewAccount('Work', '#ef4444');

    expect(created.name).toBe('Work');
    expect(created.color).toBe('#ef4444');
    expect(created.unreadCount).toBe(0);
    // A random id, never reused, and the partition is private to this app.
    expect(created.partition).toBe(`persist:magimail_${created.id}`);
    expect(created.partition).toContain(created.id);
  });
});
