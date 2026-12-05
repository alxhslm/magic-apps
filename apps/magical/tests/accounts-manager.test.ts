/**
 * Account-list and action behaviour of Magical's AccountsManager.
 *
 * The renderer lifetime it drives — creating, suspending, attaching and rebuilding
 * views — is in `lazy-accounts.test.ts`, which is where a change to the pool shows
 * up. Everything here starts from an action or from the account list.
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { BaseWindow } from 'electron';
import { configureGoogleSession } from '@magic-apps/core';
import { AccountsManager } from '../src/accounts-manager.js';
import { loadSettings, saveSetting } from '../src/settings-store.js';

/** The default `inactiveAccountSuspendMinutes`, in milliseconds. */
const DEFAULT_SUSPEND_DELAY_MS = 5 * 60 * 1000;

const TEST_USER_DATA = vi.hoisted(
  () => `/tmp/magical-accounts-manager-test-${process.pid}-${Date.now()}`,
);

/** Every view the manager has constructed, in order, with its mock webContents. */
const constructedViews = vi.hoisted(() => [] as MockView[]);

interface MockWebContents {
  loadURL: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  setBackgroundThrottling: ReturnType<typeof vi.fn>;
  isDestroyed: ReturnType<typeof vi.fn>;
  getURL: ReturnType<typeof vi.fn>;
  getTitle: ReturnType<typeof vi.fn>;
  partition: string;
  /** The handlers passed to `on`, so a test can drive a navigation event. */
  handlers: Map<string, (...args: unknown[]) => void>;
}
interface MockView {
  webContents: MockWebContents;
}

vi.mock('@magic-apps/core', async () => {
  const actual = await vi.importActual<typeof import('@magic-apps/core')>('@magic-apps/core');
  return { ...actual, configureGoogleSession: vi.fn() };
});

vi.mock('electron', () => {
  class MockWebContentsView {
    webContents: MockWebContents;
    setBounds = vi.fn();
    setBackgroundColor = vi.fn();
    setVisible = vi.fn();

    constructor(opts?: { webPreferences?: { partition?: string } }) {
      let destroyed = false;
      const handlers = new Map<string, (...args: unknown[]) => void>();
      this.webContents = {
        partition: opts?.webPreferences?.partition ?? '',
        loadURL: vi.fn(),
        close: vi.fn(() => {
          destroyed = true;
        }),
        setBackgroundThrottling: vi.fn(),
        isDestroyed: vi.fn(() => destroyed),
        getURL: vi.fn().mockReturnValue('https://calendar.google.com/calendar/r'),
        getTitle: vi.fn().mockReturnValue('Calendar'),
        handlers,
        on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
          handlers.set(event, handler);
        }),
        once: vi.fn(),
        off: vi.fn(),
        isLoading: vi.fn().mockReturnValue(false),
        insertCSS: vi.fn().mockResolvedValue(''),
        removeInsertedCSS: vi.fn().mockResolvedValue(undefined),
        setWindowOpenHandler: vi.fn(),
        executeJavaScript: vi.fn().mockImplementation((script: string) => {
          // A Calendar page the action drivers can work against, so a test that does not
          // care about a particular script does not have to answer every one of them.
          if (script.includes('eventedit')) return Promise.resolve(false);
          if (script.includes('location.pathname + location.search')) {
            return Promise.resolve('/calendar/u/0/r/week/2026/9/14');
          }
          if (script.includes('getBoundingClientRect')) {
            return Promise.resolve({ x: 100, y: 100, width: 50, height: 30 });
          }
          return Promise.resolve(true);
        }),
        sendInputEvent: vi.fn(),
        focus: vi.fn(),
        navigationHistory: {
          canGoBack: vi.fn().mockReturnValue(true),
          goBack: vi.fn(),
          canGoForward: vi.fn().mockReturnValue(true),
          goForward: vi.fn(),
        },
      } as unknown as MockWebContents;
      constructedViews.push(this as unknown as MockView);
    }
  }

  const children: unknown[] = [];
  const windowHandlers = new Map<string, () => void>();

  class MockBaseWindow {
    static __handlers = windowHandlers;
    contentView = {
      children,
      addChildView: vi.fn((v: unknown, index?: number) => {
        if (typeof index === 'number') {
          children.splice(index, 0, v);
        } else {
          children.push(v);
        }
      }),
      removeChildView: vi.fn((v: unknown) => {
        const i = children.indexOf(v);
        if (i >= 0) children.splice(i, 1);
      }),
    };
    show = vi.fn();
    showInactive = vi.fn(() => windowHandlers.get('show')?.());
    hide = vi.fn(() => windowHandlers.get('hide')?.());
    focus = vi.fn();
    setBackgroundColor = vi.fn();
    getContentSize = vi.fn().mockReturnValue([1200, 800]);
    getNativeWindowHandle = vi.fn().mockReturnValue(Buffer.alloc(8));
    isDestroyed = vi.fn().mockReturnValue(false);
    on = vi.fn((event: string, cb: () => void) => {
      windowHandlers.set(event, cb);
    });
  }

  return {
    BaseWindow: MockBaseWindow,
    WebContentsView: MockWebContentsView,
    session: {
      fromPartition: vi.fn().mockReturnValue({
        setUserAgent: vi.fn(),
        webRequest: { onBeforeSendHeaders: vi.fn(), onBeforeRequest: vi.fn() },
        clearStorageData: vi.fn().mockResolvedValue(undefined),
        clearCache: vi.fn().mockResolvedValue(undefined),
      }),
      defaultSession: {
        setUserAgent: vi.fn(),
        webRequest: { onBeforeSendHeaders: vi.fn(), onBeforeRequest: vi.fn() },
      },
    },
    app: { getPath: vi.fn().mockReturnValue(TEST_USER_DATA) },
    shell: { openExternal: vi.fn() },
    ipcMain: { on: vi.fn() },
  };
});

const ACCOUNT_A = 'account_a';
const ACCOUNT_B = 'account_b';

function seedTwoAccounts(): void {
  fs.mkdirSync(TEST_USER_DATA, { recursive: true });
  fs.writeFileSync(
    path.join(TEST_USER_DATA, 'accounts.json'),
    JSON.stringify([
      {
        id: ACCOUNT_A,
        name: 'Personal',
        partition: 'persist:magical_personal',
        color: '#a855f7',
      },
      {
        id: ACCOUNT_B,
        name: 'Work',
        partition: 'persist:magical_work',
        color: '#3b82f6',
      },
    ]),
  );
}

/** The view the manager built for a partition, or undefined if it never built one. */
function viewFor(partition: string): MockView | undefined {
  return constructedViews.find((v) => v.webContents.partition === partition);
}

/** Fire a window event the manager subscribed to. */
function emitWindowEvent(event: 'hide' | 'show'): void {
  (BaseWindow as unknown as { __handlers: Map<string, () => void> }).__handlers.get(event)?.();
}

describe('AccountsManager in Magical', () => {
  let manager: AccountsManager;
  let win: InstanceType<typeof BaseWindow>;

  afterAll(() => {
    fs.rmSync(TEST_USER_DATA, { recursive: true, force: true });
  });

  beforeEach(() => {
    vi.useFakeTimers();
    constructedViews.length = 0;
    vi.mocked(configureGoogleSession).mockClear();
    seedTwoAccounts();
    // Every test starts from "nothing remembered", so one test's choice is not the
    // next one's cold-start answer.
    saveSetting('lastActiveAccountId', '');
    win = new BaseWindow();
    win.contentView.children.length = 0;
    manager = new AccountsManager(win, '/preload.js');
  });

  afterEach(() => {
    vi.useRealTimers();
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
      const viewA = viewFor('persist:magical_personal') as unknown as {
        setVisible: ReturnType<typeof vi.fn>;
      };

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

      // The fallback puts the account on screen before it drives the page, so the view
      // is built by the switch rather than by the wake behind it.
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
      // A hidden window's page is hidden too, so the fallback shows it without focus and
      // hides it again when the action is done.
      expect(win.showInactive).toHaveBeenCalled();
      expect(win.hide).toHaveBeenCalled();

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
    it('announces the removal before the account record is dropped', () => {
      const seen: { accountId: string; stillConfigured: boolean }[] = [];
      manager.onAccountRemoving = (accountId) => {
        seen.push({
          accountId,
          stillConfigured: manager.getAccounts().some((a) => a.id === accountId),
        });
      };

      expect(manager.removeAccount(ACCOUNT_B)).toBe(true);

      // The caches keyed by the id are purged from this callback, so it has to run while
      // the account is still the one being removed rather than one already gone.
      expect(seen).toEqual([{ accountId: ACCOUNT_B, stillConfigured: true }]);
      expect(manager.getAccounts().map((a) => a.id)).toEqual([ACCOUNT_A]);
    });
  });

  describe('reordering accounts', () => {
    it('updates the order and triggers onAccountsChanged', () => {
      const changed = vi.fn();
      manager.onAccountsChanged = changed;

      manager.reorderAccounts([ACCOUNT_B, ACCOUNT_A]);
      expect(manager.getAccounts().map((a) => a.id)).toEqual([ACCOUNT_B, ACCOUNT_A]);
      expect(changed).toHaveBeenCalledTimes(1);
    });

    it('ignores an incomplete or invalid list of accounts', () => {
      const changed = vi.fn();
      manager.onAccountsChanged = changed;

      manager.reorderAccounts([ACCOUNT_B]);
      expect(manager.getAccounts().map((a) => a.id)).toEqual([ACCOUNT_A, ACCOUNT_B]);
      expect(changed).not.toHaveBeenCalled();

      manager.reorderAccounts(['unknown_1', 'unknown_2']);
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

      const view = manager.getActiveView();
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
      const linked = new AccountsManager(new BaseWindow(), '/preload.js', {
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

      const restored = new AccountsManager(new BaseWindow(), '/preload.js');

      expect(restored.getActiveAccountId()).toBe(ACCOUNT_B);
      expect(constructedViews).toHaveLength(1);
      expect(constructedViews[0].webContents.partition).toBe('persist:magical_work');
    });

    it('falls back to the first account when the link names one that is gone', () => {
      constructedViews.length = 0;
      const linked = new AccountsManager(new BaseWindow(), '/preload.js', {
        initialAccountId: 'account_removed',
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

  // `did-finish-load` is the document settling, not the sidebar painting. A read that finds
  // no rows is a sidebar that has not drawn yet, and an empty read used to return early and
  // never look again, which lost Birthdays and Tasks for the whole session.
  describe('waiting for the sidebar to paint before reading it', () => {
    const afterPaint = (m: AccountsManager, id = ACCOUNT_A) =>
      (
        m as unknown as { syncCalendarMetadataAfterPaint(id: string): Promise<void> }
      ).syncCalendarMetadataAfterPaint(id);
    const birthdays = [
      { id: 'cal-birthdays@group.calendar.google.com', name: 'Birthdays', color: '#123456' },
    ];

    it('keeps looking until the sidebar has drawn its rows', async () => {
      vi.useFakeTimers();
      const view = viewFor('persist:magical_personal')!;
      let reads = 0;
      vi.mocked(view.webContents.executeJavaScript).mockImplementation(() => {
        reads += 1;
        return Promise.resolve(reads < 3 ? [] : birthdays);
      });
      vi.mocked(view.webContents.getURL).mockReturnValue(
        'https://calendar.google.com/calendar/u/0/r/day/2026/12/5',
      );
      const changed = vi.fn();
      manager.onAccountsChanged = changed;

      const done = afterPaint(manager);
      await vi.advanceTimersByTimeAsync(2000);
      await done;

      expect(reads).toBe(3);
      expect(changed).toHaveBeenCalled();
      vi.useRealTimers();
    });

    it('gives up on a sidebar that never draws rather than reading forever', async () => {
      vi.useFakeTimers();
      const view = viewFor('persist:magical_personal')!;
      const read = vi.mocked(view.webContents.executeJavaScript);
      read.mockResolvedValue([]);
      vi.mocked(view.webContents.getURL).mockReturnValue(
        'https://calendar.google.com/calendar/u/0/r/day/2026/12/5',
      );

      const done = afterPaint(manager);
      await vi.advanceTimersByTimeAsync(5000);
      await done;

      // Five looks over 3.75s: further than the single 2.5s wait reached, and it stops.
      expect(read).toHaveBeenCalledTimes(5);
      vi.useRealTimers();
    });

    it('stops once the page is no longer a Calendar page', async () => {
      vi.useFakeTimers();
      const view = viewFor('persist:magical_personal')!;
      const read = vi.mocked(view.webContents.executeJavaScript);
      read.mockResolvedValue([]);
      vi.mocked(view.webContents.getURL).mockReturnValue('https://calendar.google.com/');

      const done = afterPaint(manager);
      await vi.advanceTimersByTimeAsync(5000);
      await done;

      // One look, then the URL says there is no sidebar to wait for.
      expect(read).toHaveBeenCalledTimes(1);
      vi.useRealTimers();
    });
  });

  // Closing the main window while syncCalendarMetadata is awaiting its DOM read
  // must not write to disk or invoke change callbacks once the window or view has gone.
  describe('in-flight calendar metadata sync across window close', () => {
    it('cancels metadata sync if window is destroyed before scrape', async () => {
      vi.mocked(win.isDestroyed).mockReturnValue(true);
      const changed = vi.fn();
      manager.onAccountsChanged = changed;

      await manager.syncCalendarMetadata(ACCOUNT_A);

      expect(changed).not.toHaveBeenCalled();
    });

    it('cancels metadata sync if window is destroyed while fetchCalendars is in flight', async () => {
      const view = viewFor('persist:magical_personal')!;
      let resolveScrape!: (val: unknown) => void;
      vi.mocked(view.webContents.executeJavaScript).mockReturnValue(
        new Promise((resolve) => {
          resolveScrape = resolve;
        }),
      );

      const changed = vi.fn();
      manager.onAccountsChanged = changed;

      const syncPromise = manager.syncCalendarMetadata(ACCOUNT_A);

      // Window is closed while scrape is in flight
      vi.mocked(win.isDestroyed).mockReturnValue(true);

      resolveScrape([
        { id: 'cal-new@group.calendar.google.com', name: 'New Cal', color: '#123456' },
      ]);

      await syncPromise;

      expect(changed).not.toHaveBeenCalled();
    });

    it('cancels metadata sync if view is destroyed while fetchCalendars is in flight', async () => {
      const view = viewFor('persist:magical_personal')!;
      let resolveScrape!: (val: unknown) => void;
      vi.mocked(view.webContents.executeJavaScript).mockReturnValue(
        new Promise((resolve) => {
          resolveScrape = resolve;
        }),
      );

      const changed = vi.fn();
      manager.onAccountsChanged = changed;

      const syncPromise = manager.syncCalendarMetadata(ACCOUNT_A);

      // View's webContents is destroyed while scrape is in flight
      vi.mocked(view.webContents.isDestroyed).mockReturnValue(true);

      resolveScrape([
        { id: 'cal-new@group.calendar.google.com', name: 'New Cal', color: '#123456' },
      ]);

      await syncPromise;

      expect(changed).not.toHaveBeenCalled();
    });
  });

  describe('smooth content resize animation', () => {
    it('animates WebContentsView width when sidebar expands in a wide window', () => {
      vi.mocked(win.getContentSize).mockReturnValue([1600, 900]);
      saveSetting('sidebarVisible', true);
      // Ensure the active view exists
      const view = viewFor('persist:magical_personal') as any;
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
      const view = viewFor('persist:magical_personal') as any;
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
      const view = viewFor('persist:magical_personal') as any;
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
      const view = viewFor('persist:magical_personal') as any;
      expect(view).toBeDefined();

      manager.animateContentResize(true, 250);
      vi.advanceTimersByTime(50);

      manager.suspendAllAccounts();

      // Advancing time further should not crash or call setBounds on destroyed views
      vi.advanceTimersByTime(300);
    });
  });
});
