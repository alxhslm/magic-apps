import { ACCOUNT_COLORS, nextAccountColor, type AccountId } from '@magic-apps/core';
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { appGroupContainerPath } from '../../../../src/main/native/native-widgets.js';
import type { CalendarAccount } from '../../../../src/main/owners/accounts/accounts.js';

// A per-run root, so two overlapping runs or a stray leftover can never collide.
const TEST_ROOT = vi.hoisted(() => `/tmp/magical-accounts-test-${process.pid}-${Date.now()}`);
const LEGACY_DIR = path.join(TEST_ROOT, 'Library', 'Application Support', 'Magical');
const GROUP_DIR = path.join(TEST_ROOT, 'Library', 'Group Containers', 'TEAM1234.group.magical');

// The module imports `app` to locate userData. Mocked so the suite never
// resolves the real Electron binary — these are pure-function tests.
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
  return makeWidgetsStub({ appGroupContainerPath: vi.fn() });
});

const { loadAccounts, saveAccounts, createAccount } =
  await import('../../../../src/main/owners/accounts/accounts.js');

/** The legacy accounts file, and the group container `loadAccounts` migrates into. */
const legacyFile = () => path.join(LEGACY_DIR, 'accounts.json');
const groupFile = () => path.join(GROUP_DIR, 'accounts.json');

function writeAccounts(dir: string, accounts: unknown[]): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'accounts.json'), JSON.stringify(accounts));
}

const SEED_ACCOUNTS: CalendarAccount[] = [
  {
    id: 'account_personal' as AccountId,
    name: 'Personal',
    partition: 'persist:magical_personal',
    color: ACCOUNT_COLORS[0],
  },
];

describe('accounts', () => {
  it('partitions every account under its own magical prefix', () => {
    // Sharing a partition with Magimail would put two apps on one Chromium
    // profile directory and collide on its SQLite locks.
    for (const account of SEED_ACCOUNTS) {
      expect(account.partition.startsWith('persist:magical_')).toBe(true);
    }
    const created = createAccount('Work', SEED_ACCOUNTS);
    expect(created.partition.startsWith('persist:magical_')).toBe(true);
    expect(created.partition).toContain(created.id);
  });

  it('gives each new account the next unused colour', () => {
    const accounts = [...SEED_ACCOUNTS];
    accounts.push(createAccount('Work', accounts));
    accounts.push(createAccount('Side', accounts));
    expect(accounts.map((a) => a.color)).toEqual([
      ACCOUNT_COLORS[0],
      ACCOUNT_COLORS[1],
      ACCOUNT_COLORS[2],
    ]);
  });

  it('wraps the colour list rather than running out', () => {
    const filler = Array.from({ length: ACCOUNT_COLORS.length }, (_, i) => ({
      id: `a${i}` as AccountId,
      name: `a${i}`,
      partition: `persist:magical_a${i}`,
      color: ACCOUNT_COLORS[i],
    }));
    expect(createAccount('Overflow', filler).color).toBe(ACCOUNT_COLORS[0]);
  });
  it('hands an account a colour nothing else in the list uses', () => {
    const withOne = [createAccount('a', [])];
    const second = createAccount('b', withOne);
    expect(second.color).not.toBe(withOne[0].color);
    expect(nextAccountColor([{ color: ACCOUNT_COLORS[0] }])).toBe(ACCOUNT_COLORS[1]);
    expect((ACCOUNT_COLORS as readonly string[]).includes(second.color)).toBe(true);
  });

  it('never reuses an id within a run', () => {
    const ids = new Set(Array.from({ length: 50 }, () => createAccount('x', SEED_ACCOUNTS).id));
    expect(ids.size).toBe(50);
  });
});

describe('loadAccounts', () => {
  afterAll(() => {
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
    // No App Group by default, so reads hit the legacy file; group tests override.
    vi.mocked(appGroupContainerPath).mockReturnValue(null);
  });

  afterEach(() => {
    vi.mocked(appGroupContainerPath).mockReturnValue(null);
  });

  it('reads and normalises the accounts file when it exists', () => {
    writeAccounts(LEGACY_DIR, [
      { id: 'acc' as AccountId, name: 'Work', partition: 'persist:magical_acc', color: '#3b82f6' },
    ]);

    const accounts = loadAccounts();
    expect(accounts).toHaveLength(1);
    expect(accounts[0].id).toBe('acc');
    expect(accounts[0].partition).toBe('persist:magical_acc');
  });

  it('reports no accounts when the accounts file is unreadable', () => {
    fs.mkdirSync(LEGACY_DIR, { recursive: true });
    fs.writeFileSync(legacyFile(), 'not json');

    expect(loadAccounts()).toEqual([]);
  });

  it('reports no accounts when no accounts file exists', () => {
    expect(loadAccounts()).toEqual([]);
  });

  it('keeps an entry missing only its display fields, so its session is not orphaned', () => {
    writeAccounts(LEGACY_DIR, [{ id: 'acc' as AccountId, partition: 'persist:magical_acc' }]);

    const accounts = loadAccounts();
    expect(accounts.map((a) => a.id)).toEqual(['acc']);
    expect(accounts[0].name).toBe('acc');
  });

  it('drops an entry that has no account id instead of keeping a nameless account', () => {
    writeAccounts(LEGACY_DIR, [
      { name: 'Work', partition: 'persist:magical_work', color: '#3b82f6' },
      { id: 'acc' as AccountId, name: 'Home', partition: 'persist:magical_home', color: '#3b82f6' },
    ]);

    const accounts = loadAccounts();
    expect(accounts.map((a) => a.id)).toEqual(['acc']);
  });

  it('prefers the App Group file over the legacy one when both exist', () => {
    vi.mocked(appGroupContainerPath).mockReturnValue(GROUP_DIR);
    writeAccounts(GROUP_DIR, [
      {
        id: 'group' as AccountId,
        name: 'Group',
        partition: 'persist:magical_group',
        color: '#3b82f6',
      },
    ]);
    writeAccounts(LEGACY_DIR, [
      {
        id: 'legacy' as AccountId,
        name: 'Legacy',
        partition: 'persist:magical_legacy',
        color: '#3b82f6',
      },
    ]);

    expect(loadAccounts()[0].id).toBe('group');
  });
  it('round-trips accounts through saveAccounts and loadAccounts', () => {
    saveAccounts([
      {
        id: 'saved' as AccountId,
        name: 'Saved',
        partition: 'persist:magical_saved',
        color: '#a855f7',
      },
    ]);

    const accounts = loadAccounts();
    expect(accounts).toHaveLength(1);
    expect(accounts[0].id).toBe('saved');
  });

  it('migrates a legacy accounts file into the group container on first read', () => {
    vi.mocked(appGroupContainerPath).mockReturnValue(GROUP_DIR);
    // The group container exists on a real install; loadAccounts writes into it.
    fs.mkdirSync(GROUP_DIR, { recursive: true });
    writeAccounts(LEGACY_DIR, [
      {
        id: 'legacy' as AccountId,
        name: 'Legacy',
        partition: 'persist:magical_legacy',
        color: '#3b82f6',
      },
    ]);

    const accounts = loadAccounts();

    expect(accounts[0].id).toBe('legacy');
    // The migrated copy now lives in the group, so a second read serves the group file.
    expect(fs.existsSync(groupFile())).toBe(true);
    expect(JSON.parse(fs.readFileSync(groupFile(), 'utf8'))[0].id).toBe('legacy');
  });
});
