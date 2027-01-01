/**
 * Keeping every account on the active account's date.
 *
 * The lock rides on the active view's route and report. These cases pin down what moves,
 * what is left alone and why a background account cannot drive the lock back.
 */
import type { AccountId } from '@magic-apps/core';
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import fs from 'node:fs';
import { BaseWindow, ipcMain } from 'electron';
import { AccountsManager } from '../../../src/main/windows/accounts-manager.js';
import { makeAccountStore } from '../../helpers/fake-accounts.js';
import type { ViewStub } from '../../native-stubs.js';
import { GCAL_VIEW_MODE_CHANNEL } from '../../../src/lib/constants.js';

const TEST_USER_DATA = vi.hoisted(() => `/tmp/magical-date-lock-${process.pid}-${Date.now()}`);
const constructedViews = vi.hoisted(() => [] as ViewStub[]);
const busyByPartition = vi.hoisted(() => new Map<string, boolean>());
const pushBlockers = vi.hoisted(() => new Map<string, Promise<void>>());
const pushedByPartition = vi.hoisted(() => new Map<string, string[]>());

vi.mock('electron', async () => {
  const { makeElectronStub, makeWebContentsStub } = await import('../../native-stubs.js');
  const electron = makeElectronStub({
    views: constructedViews,
    makeWebContents: ({ partition }) => {
      const wc = makeWebContentsStub({
        partition,
        url: 'https://calendar.google.com/calendar/u/0/r/week/2026/9/14',
        overrides: { getTitle: vi.fn(() => 'Calendar') },
      });
      const stub = wc as unknown as ViewStub['webContents'] & { setUrl: (url: string) => void };
      vi.mocked(wc.executeJavaScript).mockImplementation((script: string) => {
        if (script.includes('pushState')) {
          if (script.includes('eventedit') && (busyByPartition.get(partition) ?? false)) {
            return Promise.resolve('busy');
          }
          const pushed = /history\.pushState\(\{\}, '', "([^"]+)"\)/.exec(script)?.[1];
          const blocker = pushBlockers.get(partition);
          const apply = () => {
            if (pushed) {
              stub.setUrl(`https://calendar.google.com${pushed}`);
              pushedByPartition.set(partition, [
                ...(pushedByPartition.get(partition) ?? []),
                pushed,
              ]);
            }
            return 'moved';
          };
          return blocker ? blocker.then(apply) : Promise.resolve(apply());
        }
        if (script.includes('eventedit'))
          return Promise.resolve(busyByPartition.get(partition) ?? false);
        if (script.includes('location.pathname + location.search')) {
          return Promise.resolve(new URL(wc.getURL()).pathname + new URL(wc.getURL()).search);
        }
        return Promise.resolve(true);
      });
      return wc;
    },
  });
  vi.mocked(electron.app.getPath).mockReturnValue(TEST_USER_DATA);
  return electron;
});

const ACCOUNT_A = 'account_a' as AccountId;
const ACCOUNT_B = 'account_b' as AccountId;

const twoAccounts = () =>
  makeAccountStore([
    { id: ACCOUNT_A, name: 'Personal', partition: 'persist:magical_personal', color: '#a855f7' },
    { id: ACCOUNT_B, name: 'Work', partition: 'persist:magical_work', color: '#3b82f6' },
  ]);

function viewFor(partition: string): ViewStub | undefined {
  return constructedViews.find((v) => v.webContents.partition === partition);
}

function pushedPaths(view: ViewStub): string[] {
  return pushedByPartition.get(view.webContents.partition) ?? [];
}

function report(
  view: ViewStub,
  payload: { timeframe?: string; dateStr?: string; firstWeekday?: number },
): void {
  const handler = vi
    .mocked(ipcMain.on)
    .mock.calls.filter(([channel]) => channel === GCAL_VIEW_MODE_CHANNEL)
    .pop()?.[1] as (event: { sender: unknown }, payload: unknown) => void;
  expect(handler).toBeTypeOf('function');
  handler({ sender: view.webContents }, payload);
}

async function flush(): Promise<void> {
  await vi.waitFor(() => Promise.resolve());
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('keeping accounts on the same date', () => {
  let manager: AccountsManager;

  afterAll(() => {
    fs.rmSync(TEST_USER_DATA, { recursive: true, force: true });
  });

  beforeEach(() => {
    constructedViews.length = 0;
    busyByPartition.clear();
    pushBlockers.clear();
    pushedByPartition.clear();
    manager = new AccountsManager(new BaseWindow(), '/preload.js', twoAccounts());
  });

  /** Loads B as well as A, then puts A back on screen. */
  function loadBoth(): { viewA: ViewStub; viewB: ViewStub } {
    manager.switchAccount(ACCOUNT_B);
    manager.switchAccount(ACCOUNT_A);
    const viewA = viewFor('persist:magical_personal')!;
    const viewB = viewFor('persist:magical_work')!;
    viewA.webContents.setUrl('https://calendar.google.com/calendar/u/0/r/week/2026/9/14');
    viewB.webContents.setUrl('https://calendar.google.com/calendar/u/0/r/day/2026/9/1');
    return { viewA, viewB };
  }

  it('leaves the other accounts alone while the setting is off', async () => {
    const { viewA, viewB } = loadBoth();

    report(viewA, { timeframe: 'week', dateStr: '2026-09-17' });
    await flush();

    expect(pushedPaths(viewB)).toEqual([]);
    expect(viewB.webContents.getURL()).toBe(
      'https://calendar.google.com/calendar/u/0/r/day/2026/9/1',
    );
  });

  it('moves every other loaded account to the reported timeframe and date', async () => {
    manager.dateLock.setKeepingAccountsOnSameDate(true);
    const { viewA, viewB } = loadBoth();

    report(viewA, { timeframe: 'week', dateStr: '2026-09-17' });
    await flush();

    expect(pushedPaths(viewB)).toEqual(['/calendar/u/0/r/week/2026/9/17']);
  });

  it('moves loaded accounts immediately when the lock is switched on', async () => {
    const { viewA, viewB } = loadBoth();
    viewA.webContents.setUrl('https://calendar.google.com/calendar/u/0/r/week/2026/9/17');
    report(viewA, { timeframe: 'week', dateStr: '2026-09-17' });
    await flush();
    expect(pushedPaths(viewB)).toEqual([]);

    expect(manager.dateLock.toggleKeepingAccountsOnSameDate()).toBe(true);
    await flush();

    expect(pushedPaths(viewB)).toEqual(['/calendar/u/0/r/week/2026/9/17']);
  });

  it("uses the view URL when the active account's last report is stale", async () => {
    const { viewA, viewB } = loadBoth();
    report(viewA, { timeframe: 'week', dateStr: '2026-09-17' });
    viewA.webContents.setUrl('https://calendar.google.com/calendar/u/0/r/week/2026/9/24');
    await flush();

    expect(manager.dateLock.toggleKeepingAccountsOnSameDate()).toBe(true);
    await flush();

    expect(pushedPaths(viewB)).toEqual(['/calendar/u/0/r/week/2026/9/24']);
  });

  it('syncs to the newly active account when switched on after changing accounts', async () => {
    const { viewA, viewB } = loadBoth();
    manager.switchAccount(ACCOUNT_B);
    expect(viewB.webContents.getURL()).toBe(
      'https://calendar.google.com/calendar/u/0/r/day/2026/9/1',
    );

    expect(manager.dateLock.toggleKeepingAccountsOnSameDate()).toBe(true);
    await flush();

    expect(pushedPaths(viewA)).toEqual(['/calendar/u/0/r/day/2026/9/1']);
    expect(pushedPaths(viewB)).toEqual([]);
  });

  it('syncs other accounts when switching to a loaded account while locked', async () => {
    manager.dateLock.setKeepingAccountsOnSameDate(true);
    const { viewA, viewB } = loadBoth();

    manager.switchAccount(ACCOUNT_B);
    await flush();

    expect(viewB.webContents.getURL()).toBe(
      'https://calendar.google.com/calendar/u/0/r/day/2026/9/1',
    );
    expect(pushedPaths(viewA)).toEqual(['/calendar/u/0/r/day/2026/9/1']);
  });

  it('leaves a background account in Tasks or search alone', async () => {
    manager.dateLock.setKeepingAccountsOnSameDate(true);
    const { viewA, viewB } = loadBoth();
    viewB.webContents.setUrl('https://calendar.google.com/calendar/u/0/r/tasks');

    report(viewA, { timeframe: 'week', dateStr: '2026-09-17' });
    await flush();
    expect(pushedPaths(viewB)).toEqual([]);

    viewB.webContents.setUrl('https://calendar.google.com/calendar/u/0/r/search?q=test');
    report(viewA, { timeframe: 'week', dateStr: '2026-09-24' });
    await flush();
    expect(pushedPaths(viewB)).toEqual([]);
  });

  it('reports loaded accounts whose week starts on a different day', () => {
    const { viewA, viewB } = loadBoth();
    report(viewA, { timeframe: 'week', dateStr: '2026-09-14', firstWeekday: 2 });
    manager.switchAccount(ACCOUNT_B);
    report(viewB, { timeframe: 'week', dateStr: '2026-09-13', firstWeekday: 1 });
    manager.switchAccount(ACCOUNT_A);

    expect(manager.dateLock.dateLockWeekdayMismatch()).toEqual({
      activeAccountName: 'Personal',
      activeFirstWeekday: 2,
      others: [{ accountName: 'Work', firstWeekday: 1 }],
    });
  });

  it('coalesces rapid moves to the latest date while a move is in flight', async () => {
    manager.dateLock.setKeepingAccountsOnSameDate(true);
    const { viewA, viewB } = loadBoth();
    let release!: () => void;
    pushBlockers.set(
      'persist:magical_work',
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );

    report(viewA, { timeframe: 'week', dateStr: '2026-09-17' });
    await flush();
    report(viewA, { timeframe: 'week', dateStr: '2026-09-24' });
    report(viewA, { timeframe: 'week', dateStr: '2026-10-01' });
    release();

    await vi.waitFor(() => expect(pushedPaths(viewB)).toContain('/calendar/u/0/r/week/2026/10/1'));
    expect(pushedPaths(viewB)).not.toContain('/calendar/u/0/r/week/2026/9/24');
  });

  it("lets only the active account's report drive the lock, so a catch-up cannot drag it back", async () => {
    manager.dateLock.setKeepingAccountsOnSameDate(true);
    const { viewA, viewB } = loadBoth();
    report(viewA, { timeframe: 'week', dateStr: '2026-09-17' });
    await flush();

    report(viewB, { timeframe: 'month', dateStr: '2026-10-01' });
    await flush();

    expect(pushedPaths(viewA)).toEqual([]);
    expect(viewA.webContents.getURL()).toBe(
      'https://calendar.google.com/calendar/u/0/r/week/2026/9/14',
    );
  });

  it('skips an account with an unsaved draft and catches it up on the next move', async () => {
    manager.dateLock.setKeepingAccountsOnSameDate(true);
    const { viewA, viewB } = loadBoth();
    busyByPartition.set('persist:magical_work', true);

    report(viewA, { timeframe: 'day', dateStr: '2026-09-17' });
    await flush();
    expect(pushedPaths(viewB)).toEqual([]);

    busyByPartition.set('persist:magical_work', false);
    report(viewA, { timeframe: 'day', dateStr: '2026-09-18' });
    await flush();

    expect(pushedPaths(viewB)).toEqual(['/calendar/u/0/r/day/2026/9/18']);
  });

  it('keeps an unloaded account unloaded and opens it on the locked date when first shown', async () => {
    manager.dateLock.setKeepingAccountsOnSameDate(true);
    const viewA = viewFor('persist:magical_personal')!;
    viewA.webContents.setUrl('https://calendar.google.com/calendar/u/0/r/week/2026/9/17');

    report(viewA, { timeframe: 'week', dateStr: '2026-09-17' });
    await flush();

    expect(viewFor('persist:magical_work')).toBeUndefined();
    expect(manager.isAccountLoaded(ACCOUNT_B)).toBe(false);

    manager.switchAccount(ACCOUNT_B);
    const viewB = viewFor('persist:magical_work')!;
    expect(viewB.webContents.loadURL).toHaveBeenCalledWith(
      'https://calendar.google.com/calendar/u/0/r/week/2026/9/17',
    );
  });

  it('keeps the target account prefix when routing another loaded account', async () => {
    manager.dateLock.setKeepingAccountsOnSameDate(true);
    const { viewA, viewB } = loadBoth();
    viewB.webContents.setUrl('https://calendar.google.com/calendar/u/1/r/day/2026/9/1');

    report(viewA, { timeframe: 'month', dateStr: '2026-09-17' });
    await flush();

    expect(pushedPaths(viewB)).toEqual(['/calendar/u/1/r/month/2026/9/17']);
  });
});
