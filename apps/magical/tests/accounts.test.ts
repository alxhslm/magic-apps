import { describe, it, expect, vi, afterEach } from 'vitest';

// The module imports `app` to locate userData. Mocked so the suite never
// resolves the real Electron binary — these are pure-function tests.
vi.mock('electron', async () => {
  const { makeElectronStub } = await import('./native-stubs.js');
  const electron = makeElectronStub();
  vi.mocked(electron.app.getPath).mockReturnValue('/tmp/magical-test-accounts');
  return electron;
});
// `appGroupContainerPath` decides whether `loadAccounts` reads the group or the
// legacy file. Defaults to null (no group, as in the plain test env) and is
// overridden to a group dir in the migration test.
const mockGroupPath = vi.hoisted(() => vi.fn<() => string | null>().mockReturnValue(null));
vi.mock('../src/native-widgets.js', () => ({ appGroupContainerPath: () => mockGroupPath() }));

import fs from 'node:fs';
import path from 'node:path';

const { ACCOUNT_COLORS, DEFAULT_ACCOUNTS, loadAccounts, createAccount } =
  await import('../src/accounts.js');

describe('accounts', () => {
  it('partitions every account under its own magical prefix', () => {
    // Sharing a partition with Magimail would put two apps on one Chromium
    // profile directory and collide on its SQLite locks.
    for (const account of DEFAULT_ACCOUNTS) {
      expect(account.partition.startsWith('persist:magical_')).toBe(true);
    }
    const created = createAccount('Work', DEFAULT_ACCOUNTS);
    expect(created.partition.startsWith('persist:magical_')).toBe(true);
    expect(created.partition).toContain(created.id);
  });

  it('gives each new account the next unused colour', () => {
    const accounts = [...DEFAULT_ACCOUNTS];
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
      id: `a${i}`,
      name: `a${i}`,
      partition: `persist:magical_a${i}`,
      color: ACCOUNT_COLORS[i],
    }));
    expect(createAccount('Overflow', filler).color).toBe(ACCOUNT_COLORS[0]);
  });

  it('never reuses an id within a run', () => {
    const ids = new Set(Array.from({ length: 50 }, () => createAccount('x', DEFAULT_ACCOUNTS).id));
    expect(ids.size).toBe(50);
  });
});

describe('loadAccounts', () => {
  // The electron stub points userData here and the native addon is absent, so
  // `appGroupContainerPath` returns null and the legacy file is what is read.
  const file = path.join('/tmp/magical-test-accounts', 'accounts.json');

  afterEach(() => {
    fs.rmSync(file, { force: true });
  });

  it('reads and normalises the accounts file when it exists', () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify([
        { id: 'acc', name: 'Work', partition: 'persist:magical_acc', color: '#3b82f6' },
      ]),
    );

    const accounts = loadAccounts();
    expect(accounts).toHaveLength(1);
    expect(accounts[0].id).toBe('acc');
    expect(accounts[0].partition).toBe('persist:magical_acc');
  });
  it('falls back to the defaults when the accounts file is unreadable', () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'not json');

    expect(loadAccounts()).toEqual(DEFAULT_ACCOUNTS);
  });

  it('falls back to the defaults when no accounts file exists', () => {
    expect(loadAccounts()).toEqual(DEFAULT_ACCOUNTS);
  });
  it('prefers the App Group file over the legacy one when both exist', () => {
    const groupDir = '/tmp/magical-test-group-pref';
    const groupFile = path.join(groupDir, 'accounts.json');
    mockGroupPath.mockReturnValue(groupDir);
    fs.rmSync(groupDir, { recursive: true, force: true });
    fs.mkdirSync(groupDir, { recursive: true });
    fs.writeFileSync(
      groupFile,
      JSON.stringify([
        { id: 'group', name: 'Group', partition: 'persist:magical_group', color: '#3b82f6' },
      ]),
    );
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify([
        { id: 'legacy', name: 'Legacy', partition: 'persist:magical_legacy', color: '#3b82f6' },
      ]),
    );

    expect(loadAccounts()[0].id).toBe('group');
    mockGroupPath.mockReturnValue(null);
  });

  it('migrates a legacy accounts file into the group container on first read', () => {
    const groupDir = '/tmp/magical-test-group';
    const groupFile = path.join(groupDir, 'accounts.json');
    mockGroupPath.mockReturnValue(groupDir);
    fs.rmSync(groupDir, { recursive: true, force: true });
    fs.mkdirSync(groupDir, { recursive: true });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify([
        { id: 'legacy', name: 'Legacy', partition: 'persist:magical_legacy', color: '#3b82f6' },
      ]),
    );

    const accounts = loadAccounts();

    expect(accounts[0].id).toBe('legacy');
    // The migrated copy now lives in the group, so a second read serves the group file.
    expect(fs.existsSync(groupFile)).toBe(true);
    expect(JSON.parse(fs.readFileSync(groupFile, 'utf8'))[0].id).toBe('legacy');
    mockGroupPath.mockReturnValue(null);
  });
});
