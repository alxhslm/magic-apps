import type { AccountId } from '@magic-apps/core';
/**
 * Account-list and action behaviour of Magical's AccountsManager.
 *
 * The renderer lifetime it drives — creating, suspending, attaching and rebuilding
 * views — is in `lazy-accounts.test.ts`, which is where a change to the pool shows
 * up. Everything here starts from an action or from the account list.
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll, type Mock } from 'vitest';
import fs from 'node:fs';
import { BaseWindow, ipcMain, session, type WebContents } from 'electron';
import {
  AccountsManager,
  clearAccountSession,
} from '../../../src/main/windows/accounts-manager.js';
import {
  CALENDAR_LIST_CHANNEL,
  GCAL_EDIT_WINDOW_CHANNEL,
  GCAL_GRID_SCROLL_CHANNEL,
  GCAL_VIEW_MODE_CHANNEL,
} from '../../../src/lib/constants.js';
import { makeAccountStore } from '../../helpers/fake-accounts.js';
import type { ViewStub } from '../../native-stubs.js';
import { loadSettings, saveSetting } from '../../../src/main/owners/settings/settings-store.js';

/** The editor window a popout request opens. Observed rather than built here. */
const openEventEditWindow = vi.fn();
vi.mock('../../../src/main/windows/event-edit-window.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/main/windows/event-edit-window.js')>()),
  openEventEditWindow: (options: unknown) => openEventEditWindow(options),
}));

/** The default `inactiveAccountSuspendMinutes`, in milliseconds. */
const DEFAULT_SUSPEND_DELAY_MS = 5 * 60 * 1000;

const TEST_USER_DATA = vi.hoisted(
  () => `/tmp/magical-accounts-manager-test-${process.pid}-${Date.now()}`,
);

/** Every view the manager has constructed, in order, with its mock webContents. */
const constructedViews = vi.hoisted(() => [] as ViewStub[]);

/** One webContents id per partition, as Electron gives every view its own. */
const webContentsIdFor = vi.hoisted(() => {
  const ids = new Map<string, number>();
  return (partition: string): number => {
    const held = ids.get(partition);
    if (held !== undefined) return held;
    const id = ids.size + 1;
    ids.set(partition, id);
    return id;
  };
});

vi.mock('electron', async () => {
  const { makeElectronStub, makeWebContentsStub } = await import('../../native-stubs.js');
  const electron = makeElectronStub({
    views: constructedViews,
    // A Calendar page the drivers can work against, so a test answers only the
    // scripts it cares about.
    makeWebContents: ({ partition }) =>
      makeWebContentsStub({
        partition,
        url: 'https://calendar.google.com/calendar/r',
        overrides: {
          id: webContentsIdFor(partition),
          getTitle: vi.fn(() => 'Calendar'),
          executeJavaScript: vi.fn((script: string) => {
            if (script.includes('eventedit')) return Promise.resolve(false);
            if (script.includes('location.pathname + location.search')) {
              return Promise.resolve('/calendar/u/0/r/week/2026/9/14');
            }
            if (script.includes('getBoundingClientRect')) {
              return Promise.resolve({ x: 100, y: 100, width: 50, height: 30 });
            }
            return Promise.resolve(true);
          }),
        },
      }),
  });
  vi.mocked(electron.app.getPath).mockReturnValue(TEST_USER_DATA);
  return electron;
});

const ACCOUNT_A = 'account_a' as AccountId;
const ACCOUNT_B = 'account_b' as AccountId;

/** The two accounts the manager is built against, injected so it never reads the file. */
const twoAccounts = () =>
  makeAccountStore([
    { id: ACCOUNT_A, name: 'Personal', partition: 'persist:magical_personal', color: '#a855f7' },
    { id: ACCOUNT_B, name: 'Work', partition: 'persist:magical_work', color: '#3b82f6' },
  ]);

/** The view the manager built for a partition, or undefined if it never built one. */
function viewFor(partition: string): ViewStub | undefined {
  return constructedViews.find((v) => v.webContents.partition === partition);
}

/** Fire a window event the manager subscribed to. */
function emitWindowEvent(event: 'hide' | 'show'): void {
  (BaseWindow as unknown as { __handlers: Map<string, () => void> }).__handlers.get(event)?.();
}

/** The handler the window most recently put on an IPC channel. */
function channelHandler(
  channel: string,
): (event: { sender: WebContents }, payload: unknown) => void {
  const handler = vi
    .mocked(ipcMain.on)
    .mock.calls.filter(([name]) => name === channel)
    .pop()?.[1] as ((event: { sender: WebContents }, payload: unknown) => void) | undefined;
  expect(handler).toBeTypeOf('function');
  return handler!;
}

describe('AccountsManager in Magical', () => {
  let manager: AccountsManager;
  let store: ReturnType<typeof makeAccountStore>;
  let win: InstanceType<typeof BaseWindow>;
  let hideWindow: Mock<(reason: string) => void>;

  afterAll(() => {
    fs.rmSync(TEST_USER_DATA, { recursive: true, force: true });
  });

  beforeEach(() => {
    vi.useFakeTimers();
    constructedViews.length = 0;
    // Every test starts from "nothing remembered", so one test's choice is not the
    // next one's cold-start answer.
    saveSetting('lastActiveAccountId', '');
    win = new BaseWindow();
    win.contentView.children.length = 0;
    hideWindow = vi.fn((reason: string) => {
      void reason;
      win.hide();
    });
    store = twoAccounts();
    manager = new AccountsManager(win, '/preload.js', store, { hideWindow });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('flushes every account partition, not a fixed pair', () => {
    const partitions = manager.getAccounts().map((a) => a.partition);

    manager.flushAccountSessions();

    const flushed = vi
      .mocked(session.fromPartition)
      .mock.calls.filter(([name]) => partitions.includes(name))
      .map(([name]) => name);
    expect(new Set(flushed)).toEqual(new Set(partitions));
  });

  describe('waking suspended accounts for event actions', () => {
    it('wakes a suspended account on revealEvent and navigates to Calendar login URL', async () => {
      expect(manager.isAccountLoaded(ACCOUNT_B)).toBe(false);

      const revealPromise = manager.revealEvent(ACCOUNT_B, 'EID_123', new Date(2026, 8, 17));

      const viewB = viewFor('persist:magical_work');
      expect(viewB).toBeDefined();

      // The script that pushes state is the one that waits for Calendar to stop
      // redrawing, so what it resolves with is whether the route arrived.
      let livePath = '/calendar/r';
      viewB!.webContents.getURL.mockImplementation(() => `https://calendar.google.com${livePath}`);

      vi.mocked(viewB!.webContents.executeJavaScript).mockImplementation((script: string) => {
        if (script.includes('eventedit')) return Promise.resolve(false);
        if (script.includes('data-viewkey')) return Promise.resolve(null);
        if (script.includes('pushState')) {
          const pushed = /history\.pushState\(\{\}, '', "([^"]+)"\)/.exec(script)?.[1];
          if (pushed) livePath = pushed;
          return Promise.resolve(true);
        }
        return Promise.resolve(true);
      });

      // Waking the view runs on timers this suite has faked.
      await vi.advanceTimersByTimeAsync(6000);

      const outcome = await revealPromise;
      expect(outcome).toBe('revealed');
      expect(viewB!.webContents.loadURL).toHaveBeenCalledWith(
        'https://accounts.google.com/ServiceLogin?service=cl&continue=https://calendar.google.com/calendar/r',
      );
    });

    it('wakes a previously suspended Calendar view straight to the target day URL', async () => {
      // Load Account B, browse a week in September, then let it suspend.
      manager.switchAccount(ACCOUNT_B);
      const firstViewB = viewFor('persist:magical_work')!;
      firstViewB.webContents.getURL.mockReturnValue(
        'https://calendar.google.com/calendar/u/0/r/week/2026/9/7',
      );
      manager.switchAccount(ACCOUNT_A);
      vi.advanceTimersByTime(DEFAULT_SUSPEND_DELAY_MS);
      expect(manager.isAccountLoaded(ACCOUNT_B)).toBe(false);

      // Revealing an event on 2026-09-17 should wake straight to that week rather than 2026-09-07.
      manager.switchAccount(ACCOUNT_B, new Date(2026, 8, 17));
      const wokenViewB = constructedViews
        .filter((v) => v.webContents.partition === 'persist:magical_work')
        .at(-1)!;
      expect(wokenViewB.webContents.loadURL).toHaveBeenCalledWith(
        'https://calendar.google.com/calendar/u/0/r/week/2026/9/17',
      );
    });

    it('short-circuits switchAccount when the target account is already active and attached', () => {
      const switched = vi.fn();
      const changed = vi.fn();
      manager.onAccountSwitched = switched;
      manager.onAccountsChanged = changed;
      const viewA = viewFor('persist:magical_personal')!;

      manager.switchAccount(ACCOUNT_A);

      expect(switched).not.toHaveBeenCalled();
      expect(changed).not.toHaveBeenCalled();
      expect(viewA.setVisible).toHaveBeenCalledWith(true);
    });

    it('wakes a suspended account on performRsvp and schedules suspension after action', async () => {
      expect(manager.isAccountLoaded(ACCOUNT_B)).toBe(false);
      const switched = vi.fn();
      manager.onAccountSwitched = switched;

      const outcome = await manager.performRsvp(ACCOUNT_B, 'EID_123', 'yes', new Date(2026, 8, 17));
      expect(outcome).toBe('ok');

      // The fallback puts the account on screen first, so the switch builds the view, not the
      // wake behind it.
      const viewB = viewFor('persist:magical_work');
      expect(viewB).toBeDefined();
      expect(viewB!.webContents.loadURL).toHaveBeenCalledWith(
        'https://accounts.google.com/ServiceLogin?service=cl&continue=https://calendar.google.com/calendar/r',
      );
      expect(switched.mock.calls.map(([id]) => id)).toEqual([ACCOUNT_B, ACCOUNT_A]);
      expect(manager.getActiveAccountId()).toBe(ACCOUNT_A);

      vi.advanceTimersByTime(DEFAULT_SUSPEND_DELAY_MS);
      expect(viewB!.webContents.close).toHaveBeenCalled();
      expect(manager.isAccountLoaded(ACCOUNT_B)).toBe(false);
    });

    it('re-suspends the account on screen when an event action wakes it while the window is hidden', async () => {
      // The account on screen is normally exempt from suspension. While the window is
      // hidden it is not, and an action that wakes it must hand its renderer back to
      // the timer rather than leave it awake because it happens to be the active one.
      emitWindowEvent('hide');
      manager.setSuspendDelayMinutes(1);
      manager.suspendAllAccounts();
      expect(manager.isAccountLoaded(ACCOUNT_A)).toBe(false);

      const rsvpPromise = manager.performRsvp(ACCOUNT_A, 'EID_123', 'yes', new Date(2026, 8, 17));
      // The direct write is tried first and declines before the view is woken.
      await Promise.resolve();
      // The original view was closed on suspend, so the wake built a second one.
      const viewA = constructedViews
        .filter((v) => v.webContents.partition === 'persist:magical_personal')
        .at(-1)!;
      vi.mocked(viewA.webContents.executeJavaScript).mockImplementation((script: string) => {
        if (script.includes('location.pathname + location.search')) {
          return Promise.resolve('/calendar/u/0/r/week/2026/9/14');
        }
        if (script.includes('eventedit')) return Promise.resolve(false);
        if (script.includes('getBoundingClientRect')) {
          return Promise.resolve({ x: 100, y: 100, width: 50, height: 30 });
        }
        return Promise.resolve(true);
      });

      expect(await rsvpPromise).toBe('ok');
      expect(viewA.webContents.loadURL).toHaveBeenCalled();
      // A hidden window's page is hidden too, so the fallback shows it without focus, then
      // hides it again.
      expect(win.showInactive).toHaveBeenCalled();
      expect(win.hide).toHaveBeenCalled();
      expect(hideWindow).toHaveBeenCalledWith('panel-action');

      vi.advanceTimersByTime(60 * 1000);
      expect(viewA.webContents.close).toHaveBeenCalled();
      expect(manager.isAccountLoaded(ACCOUNT_A)).toBe(false);
    });

    it('re-suspends the account on screen when the window was built in the background', async () => {
      // Never shown, so the account on screen is not exempt from suspension.
      manager.setSuspendDelayMinutes(1);
      manager.suspendAllAccounts();
      expect(manager.isAccountLoaded(ACCOUNT_A)).toBe(false);

      const rsvpPromise = manager.performRsvp(ACCOUNT_A, 'EID_123', 'yes', new Date(2026, 8, 17));
      await Promise.resolve();
      const viewA = constructedViews
        .filter((v) => v.webContents.partition === 'persist:magical_personal')
        .at(-1)!;
      vi.mocked(viewA.webContents.executeJavaScript).mockImplementation((script: string) => {
        if (script.includes('location.pathname + location.search')) {
          return Promise.resolve('/calendar/u/0/r/week/2026/9/14');
        }
        if (script.includes('eventedit')) return Promise.resolve(false);
        if (script.includes('getBoundingClientRect')) {
          return Promise.resolve({ x: 100, y: 100, width: 50, height: 30 });
        }
        return Promise.resolve(true);
      });

      expect(await rsvpPromise).toBe('ok');
      expect(win.showInactive).toHaveBeenCalled();
      expect(win.hide).toHaveBeenCalled();

      vi.advanceTimersByTime(60 * 1000);
      expect(viewA.webContents.close).toHaveBeenCalled();
      expect(manager.isAccountLoaded(ACCOUNT_A)).toBe(false);
    });

    it('re-suspends the account on screen when the toolbar wakes it while the window is hidden', async () => {
      // The toolbar action shares `wakeAccountForAction` with the event actions; the
      // release that puts the view back is the same one, so the guard has to let the
      // account on screen go to sleep while the window is hidden here too.
      emitWindowEvent('hide');
      manager.setSuspendDelayMinutes(1);
      manager.suspendAllAccounts();
      expect(manager.isAccountLoaded(ACCOUNT_A)).toBe(false);

      await manager.triggerCalendarAction('navToday');

      const viewA = constructedViews
        .filter((v) => v.webContents.partition === 'persist:magical_personal')
        .at(-1)!;
      expect(viewA.webContents.loadURL).toHaveBeenCalled();

      vi.advanceTimersByTime(60 * 1000);
      expect(viewA.webContents.close).toHaveBeenCalled();
      expect(manager.isAccountLoaded(ACCOUNT_A)).toBe(false);
    });
  });

  describe('removing an account', () => {
    it('announces the removed account through the store', () => {
      const store = makeAccountStore([
        {
          id: ACCOUNT_A,
          name: 'Personal',
          partition: 'persist:magical_personal',
          color: '#a855f7',
        },
        { id: ACCOUNT_B, name: 'Work', partition: 'persist:magical_work', color: '#3b82f6' },
      ]);
      const managerWithStore = new AccountsManager(win, '/preload.js', store, { hideWindow });
      const removed: string[] = [];
      store.onChanged((change) => {
        if (change.type === 'removed') removed.push(change.account.id);
      });

      expect(managerWithStore.removeAccount(ACCOUNT_B)).toBe(true);

      expect(removed).toEqual([ACCOUNT_B]);
      expect(managerWithStore.getAccounts().map((a) => a.id)).toEqual([ACCOUNT_A]);
    });

    it('clears a partition session without a manager or view', async () => {
      const account = {
        id: ACCOUNT_A,
        name: 'Personal',
        partition: 'persist:magical_personal',
        color: '#a855f7',
      };
      const fromPartition = vi.mocked(session.fromPartition);
      fromPartition.mockClear();

      await clearAccountSession(account);

      expect(fromPartition).toHaveBeenCalledWith(account.partition);
      const ses = fromPartition.mock.results[0]?.value as unknown as {
        clearStorageData: Mock;
      };
      expect(ses.clearStorageData).toHaveBeenCalledTimes(1);
    });

    it('switches off the active account before announcing its removal', () => {
      const store = makeAccountStore([
        {
          id: ACCOUNT_A,
          name: 'Personal',
          partition: 'persist:magical_personal',
          color: '#a855f7',
        },
        { id: ACCOUNT_B, name: 'Work', partition: 'persist:magical_work', color: '#3b82f6' },
      ]);
      const managerWithStore = new AccountsManager(win, '/preload.js', store, { hideWindow });
      const seen: Array<{
        active: AccountId | undefined;
        ids: AccountId[];
        remembered: string;
      }> = [];
      store.onChanged((change) => {
        if (change.type === 'removed') {
          seen.push({
            active: managerWithStore.getActiveAccountId(),
            ids: store.list().map((a) => a.id),
            remembered: loadSettings().lastActiveAccountId,
          });
        }
      });

      expect(managerWithStore.removeAccount(ACCOUNT_A)).toBe(true);

      expect(seen).toEqual([{ active: ACCOUNT_B, ids: [ACCOUNT_B], remembered: ACCOUNT_B }]);
      expect(managerWithStore.getActiveAccountId()).toBe(ACCOUNT_B);
      expect(loadSettings().lastActiveAccountId).toBe(ACCOUNT_B);
    });

    it('falls back to the previous account when removing the last active account', () => {
      const store = makeAccountStore([
        { id: ACCOUNT_A, name: 'Personal', partition: 'persist:a', color: '#111111' },
        { id: ACCOUNT_B, name: 'Work', partition: 'persist:b', color: '#222222' },
      ]);
      const managerWithStore = new AccountsManager(win, '/preload.js', store, { hideWindow });
      managerWithStore.switchAccount(ACCOUNT_B);

      expect(managerWithStore.removeAccount(ACCOUNT_B)).toBe(true);

      expect(managerWithStore.getActiveAccountId()).toBe(ACCOUNT_A);
      expect(loadSettings().lastActiveAccountId).toBe(ACCOUNT_A);
    });
  });

  describe('account configuration across windows', () => {
    it('reads live configuration and stops following the store after dispose', () => {
      const shared = makeAccountStore();
      const first = new AccountsManager(win, '/preload.js', shared, { hideWindow });
      const changed = vi.fn();
      first.onAccountsChanged = changed;
      first.dispose();

      const second = new AccountsManager(new BaseWindow(), '/preload.js', shared, { hideWindow });
      shared.add({
        id: ACCOUNT_B,
        name: 'Work',
        partition: 'persist:magical_work',
        color: '#3b82f6',
      });

      expect(changed).not.toHaveBeenCalled();
      expect(second.getAccounts().map((a) => a.id)).toEqual(['account_personal', ACCOUNT_B]);
      expect(shared.list().map((a) => a.id)).toEqual(['account_personal', ACCOUNT_B]);
    });
  });

  describe('reordering accounts', () => {
    it('updates the order and triggers onAccountsChanged', () => {
      const changed = vi.fn();
      manager.onAccountsChanged = changed;

      expect(store.reorder([ACCOUNT_B, ACCOUNT_A])).toBe(true);
      expect(manager.getAccounts().map((a) => a.id)).toEqual([ACCOUNT_B, ACCOUNT_A]);
      expect(changed).toHaveBeenCalledTimes(1);
    });

    it('ignores an incomplete or invalid list of accounts', () => {
      const changed = vi.fn();
      manager.onAccountsChanged = changed;

      expect(store.reorder([ACCOUNT_B])).toBe(false);
      expect(manager.getAccounts().map((a) => a.id)).toEqual([ACCOUNT_A, ACCOUNT_B]);
      expect(changed).not.toHaveBeenCalled();

      expect(store.reorder(['unknown_1' as AccountId, 'unknown_2' as AccountId])).toBe(false);
      expect(manager.getAccounts().map((a) => a.id)).toEqual([ACCOUNT_A, ACCOUNT_B]);
      expect(changed).not.toHaveBeenCalled();
    });
  });

  describe('history navigation', () => {
    it('navigates history back and forward for active view', () => {
      const view = manager.getActiveView();
      expect(view).toBeDefined();

      (
        view!.webContents.navigationHistory.canGoBack as unknown as ReturnType<typeof vi.fn>
      ).mockReturnValue(true);
      expect(manager.canGoBack()).toBe(true);
      expect(manager.goBack()).toBe(true);
      expect(view!.webContents.navigationHistory.goBack).toHaveBeenCalledTimes(1);

      (
        view!.webContents.navigationHistory.canGoBack as unknown as ReturnType<typeof vi.fn>
      ).mockReturnValue(false);
      expect(manager.canGoBack()).toBe(false);
      expect(manager.goBack()).toBe(false);

      (
        view!.webContents.navigationHistory.canGoForward as unknown as ReturnType<typeof vi.fn>
      ).mockReturnValue(true);
      expect(manager.canGoForward()).toBe(true);
      expect(manager.goForward()).toBe(true);
      expect(view!.webContents.navigationHistory.goForward).toHaveBeenCalledTimes(1);

      (
        view!.webContents.navigationHistory.canGoForward as unknown as ReturnType<typeof vi.fn>
      ).mockReturnValue(false);
      expect(manager.canGoForward()).toBe(false);
      expect(manager.goForward()).toBe(false);
    });

    it('reports a navigation in the active view so the menu can follow it', () => {
      const onHistoryChanged = vi.fn();
      manager.onHistoryChanged = onHistoryChanged;

      const view = manager.getActiveView() as ViewStub | undefined;
      expect(view).toBeDefined();

      view!.webContents.handlers.get('did-navigate-in-page')?.({}, 'https://calendar.google.com/');
      expect(onHistoryChanged).toHaveBeenCalledTimes(1);
    });
  });

  describe('cold start account selection', () => {
    afterEach(() => {
      saveSetting('lastActiveAccountId', '');
    });

    it('builds the launch-linked account, not the first in the list', () => {
      constructedViews.length = 0;
      const linked = new AccountsManager(new BaseWindow(), '/preload.js', twoAccounts(), {
        initialAccountId: ACCOUNT_B,
      });

      expect(linked.getActiveAccountId()).toBe(ACCOUNT_B);
      expect(constructedViews).toHaveLength(1);
      expect(constructedViews[0].webContents.partition).toBe('persist:magical_work');
      expect(viewFor('persist:magical_personal')).toBeUndefined();
    });

    it('restores the last active account when no link names one', () => {
      saveSetting('lastActiveAccountId', ACCOUNT_B);
      constructedViews.length = 0;

      const restored = new AccountsManager(new BaseWindow(), '/preload.js', twoAccounts());

      expect(restored.getActiveAccountId()).toBe(ACCOUNT_B);
      expect(constructedViews).toHaveLength(1);
      expect(constructedViews[0].webContents.partition).toBe('persist:magical_work');
    });

    it('falls back to the first account when the link names one that is gone', () => {
      constructedViews.length = 0;
      const linked = new AccountsManager(new BaseWindow(), '/preload.js', twoAccounts(), {
        initialAccountId: 'account_removed' as AccountId,
      });

      expect(linked.getActiveAccountId()).toBe(ACCOUNT_A);
      expect(constructedViews).toHaveLength(1);
      expect(constructedViews[0].webContents.partition).toBe('persist:magical_personal');
    });

    it('records the account on screen on the way out', () => {
      manager.switchAccount(ACCOUNT_B);
      manager.persistActiveAccount();

      expect(loadSettings().lastActiveAccountId).toBe(ACCOUNT_B);
    });
  });

  describe('smooth content resize animation', () => {
    it('animates WebContentsView width when sidebar expands in a wide window', () => {
      vi.mocked(win.getContentSize).mockReturnValue([1600, 900]);
      saveSetting('sidebarVisible', true);
      // Ensure the active view exists
      const view = viewFor('persist:magical_personal')!;
      expect(view).toBeDefined();

      vi.mocked(view.setBounds).mockClear();

      // Trigger expand animation: sidebarVisible = true (shrinks content from 1600 to 1260)
      manager.animateContentResize(true, 250);

      // Advance halfway through animation
      vi.advanceTimersByTime(128);
      const intermediateCalls = vi.mocked(view.setBounds).mock.calls;
      expect(intermediateCalls.length).toBeGreaterThan(0);
      const midWidth = intermediateCalls[intermediateCalls.length - 1][0].width;
      expect(midWidth).toBeLessThan(1600);
      expect(midWidth).toBeGreaterThan(1260);

      // Advance to completion
      vi.advanceTimersByTime(150);
      expect(view.setBounds).toHaveBeenLastCalledWith(
        expect.objectContaining({
          x: 0,
          width: 1260,
        }),
      );
    });

    it('animates WebContentsView width when sidebar collapses in a wide window', () => {
      vi.mocked(win.getContentSize).mockReturnValue([1600, 900]);
      saveSetting('sidebarVisible', false);
      const view = viewFor('persist:magical_personal')!;
      expect(view).toBeDefined();

      vi.mocked(view.setBounds).mockClear();

      // Trigger collapse animation: sidebarVisible = false (expands content from 1260 to 1600)
      manager.animateContentResize(false, 250);

      // Advance halfway through animation
      vi.advanceTimersByTime(128);
      const intermediateCalls = vi.mocked(view.setBounds).mock.calls;
      expect(intermediateCalls.length).toBeGreaterThan(0);
      const midWidth = intermediateCalls[intermediateCalls.length - 1][0].width;
      expect(midWidth).toBeGreaterThan(1260);
      expect(midWidth).toBeLessThan(1600);

      // Advance to completion
      vi.advanceTimersByTime(150);
      expect(view.setBounds).toHaveBeenLastCalledWith(
        expect.objectContaining({
          x: 0,
          width: 1600,
        }),
      );
    });

    it('cancels ongoing content animation when updateLayout is called', () => {
      vi.mocked(win.getContentSize).mockReturnValue([1600, 900]);
      const view = viewFor('persist:magical_personal')!;
      expect(view).toBeDefined();

      manager.animateContentResize(true, 250);
      vi.advanceTimersByTime(50);
      const callsBefore = vi.mocked(view.setBounds).mock.calls.length;

      // An explicit layout update cancels the timer
      manager.updateLayout();
      const callsAfterUpdate = vi.mocked(view.setBounds).mock.calls.length;
      expect(callsAfterUpdate).toBeGreaterThan(callsBefore);

      // Advancing time further should not produce additional animation frames
      vi.advanceTimersByTime(300);
      expect(vi.mocked(view.setBounds).mock.calls.length).toBe(callsAfterUpdate);
    });

    it('cancels ongoing content animation on suspendAllAccounts', () => {
      vi.mocked(win.getContentSize).mockReturnValue([1600, 900]);
      const view = viewFor('persist:magical_personal')!;
      expect(view).toBeDefined();

      manager.animateContentResize(true, 250);
      vi.advanceTimersByTime(50);

      manager.suspendAllAccounts();

      // Advancing time further should not crash or call setBounds on destroyed views
      vi.advanceTimersByTime(300);
    });
  });

  // These build the real window over the stubbed Electron boundary rather than a stub of the
  // window itself, so they pin what it does across the seam to the calendar owner: the
  // observation it registers, the channels it registers, the store each report lands in,
  // and the sidebar read off a finished load.
  describe('the calendar owner the window builds', () => {
    const SYNC_RANGE_FILTER = 'https://calendar.google.com/calendar/u/*/sync.*';
    const PARTITIONS = ['persist:magical_personal', 'persist:magical_work'];

    /** What each range-request registration on a partition's session was given. */
    const rangeRegistrations = (partition: string) =>
      (
        vi.mocked(session.fromPartition(partition).webRequest.onBeforeRequest) as unknown as Mock
      ).mock.calls
        .filter(([filter]) => (filter as { urls?: string[] })?.urls?.[0] === SYNC_RANGE_FILTER)
        .map(([, listener]) => listener);

    /** Stops the manager the suite already built counting as a registration. */
    const clearRangeRegistrations = () => {
      for (const partition of PARTITIONS) {
        vi.mocked(session.fromPartition(partition).webRequest.onBeforeRequest).mockClear();
      }
    };

    it('watches every configured partition from construction, and stops for a removed one', () => {
      clearRangeRegistrations();
      const seam = new AccountsManager(new BaseWindow(), '/preload.js', twoAccounts());

      expect(rangeRegistrations('persist:magical_personal')).toEqual([expect.any(Function)]);
      expect(rangeRegistrations('persist:magical_work')).toEqual([expect.any(Function)]);

      seam.removeAccount(ACCOUNT_B);

      // The partition and its cookies stay; the observer for the removed record does not.
      expect(rangeRegistrations('persist:magical_work')).toEqual([expect.any(Function), null]);
      expect(rangeRegistrations('persist:magical_personal')).toEqual([expect.any(Function)]);
    });

    it('takes the observers and every channel off on dispose', () => {
      clearRangeRegistrations();
      const onCallsBefore = vi.mocked(ipcMain.on).mock.calls.length;
      const seam = new AccountsManager(new BaseWindow(), '/preload.js', twoAccounts());
      const registered = new Map<string, unknown>();
      for (const [channel, listener] of vi.mocked(ipcMain.on).mock.calls.slice(onCallsBefore)) {
        registered.set(channel, listener);
      }
      expect(registered.size).toBe(4);
      vi.mocked(ipcMain.removeListener).mockClear();

      seam.dispose();

      for (const partition of PARTITIONS) {
        expect(rangeRegistrations(partition).at(-1)).toBeNull();
      }
      // Exact and by listener identity: another channel the window owns has to be taken off
      // on dispose and added to this list, and a removal of the wrong listener would leak.
      expect(vi.mocked(ipcMain.removeListener).mock.calls).toEqual([
        [CALENDAR_LIST_CHANNEL, registered.get(CALENDAR_LIST_CHANNEL)],
        [GCAL_EDIT_WINDOW_CHANNEL, registered.get(GCAL_EDIT_WINDOW_CHANNEL)],
        [GCAL_VIEW_MODE_CHANNEL, registered.get(GCAL_VIEW_MODE_CHANNEL)],
        [GCAL_GRID_SCROLL_CHANNEL, registered.get(GCAL_GRID_SCROLL_CHANNEL)],
      ]);
    });

    it('writes the calendars a view reports to the account that view belongs to', () => {
      manager.switchAccount(ACCOUNT_B);
      const viewB = viewFor('persist:magical_work')!;

      channelHandler(CALENDAR_LIST_CHANNEL)(
        { sender: viewB.webContents as unknown as WebContents },
        [
          {
            id: 'me@home.example',
            name: 'Work',
            colourIndex: null,
            colourValue: 0x03e596,
            colourKind: 1,
            defaultReminderMinutes: [],
          },
        ],
      );

      expect(store.get(ACCOUNT_B)?.calendars).toEqual([
        { id: 'me@home.example', name: 'Work', color: '#03E596' },
      ]);
      expect(store.get(ACCOUNT_A)?.calendars).toBeUndefined();
    });

    it('sends a popout request to the editor on the asking view account', () => {
      manager.switchAccount(ACCOUNT_B);
      const viewB = viewFor('persist:magical_work')!;

      channelHandler(GCAL_EDIT_WINDOW_CHANNEL)(
        { sender: viewB.webContents as unknown as WebContents },
        { eid: 'abc123 me@home.example' },
      );

      expect(openEventEditWindow).toHaveBeenCalledWith(
        expect.objectContaining({
          eid: 'abc123 me@home.example',
          partition: 'persist:magical_work',
          accountIndex: 1,
        }),
      );
    });

    it('reads the sidebar once the account view finishes loading', async () => {
      const view = viewFor('persist:magical_personal')!;
      const birthdays = [
        { id: 'cal-birthdays@group.calendar.google.com', name: 'Birthdays', color: '#123456' },
      ];
      vi.mocked(view.webContents.executeJavaScript).mockResolvedValue(birthdays);

      view.webContents.handlers.get('did-finish-load')?.({});
      // The read starts on the event rather than blocking it.
      await vi.advanceTimersByTimeAsync(0);

      expect(store.get(ACCOUNT_A)?.calendars).toEqual(birthdays);
    });
  });
});
