/**
 * How Magical's AccountsManager hands the on-screen event to its window's
 * `EventSelectionController`: the delegation, the editor-route feed from `updateViewMode`,
 * the account-switch announcement and the removal cleanup.
 *
 * The behaviour of the controller itself lives in `event-app-link.test.ts`; what is pinned
 * here is that the manager calls into it at the right moments.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import fs from 'node:fs';
import { BaseWindow, ipcMain } from 'electron';
import type { AccountId } from '@magic-apps/core';

const TEST_USER_DATA = vi.hoisted(
  () => `/tmp/magical-event-selection-wiring-${process.pid}-${Date.now()}`,
);

const views = vi.hoisted(() => [] as import('../../native-stubs.js').ViewStub[]);

vi.mock('electron', async () => {
  const { makeElectronStub, makeWebContentsStub } = await import('../../native-stubs.js');
  const electron = makeElectronStub({
    views,
    makeWebContents: ({ partition }) =>
      makeWebContentsStub({
        partition,
        url: 'https://calendar.google.com/calendar/r',
        overrides: { getTitle: vi.fn(() => 'Calendar') },
      }),
  });
  vi.mocked(electron.app.getPath).mockReturnValue(TEST_USER_DATA);
  return electron;
});

vi.mock('@magic-apps/core/logger', async () => {
  const { makeLoggerStub } = await import('../../native-stubs.js');
  return makeLoggerStub({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } });
});

import { AccountsManager } from '../../../src/main/windows/accounts-manager.js';
import { EventSelectionController } from '../../../src/main/windows/event-selection.js';
import { makeAccountStore } from '../../helpers/fake-accounts.js';
import { saveSetting } from '../../../src/main/owners/settings/settings-store.js';
import type { NormalizedCalendarEvent } from '../../../src/lib/calendar-decoder.js';
import type { ViewStub } from '../../native-stubs.js';
import {
  CALENDAR_LIST_CHANNEL,
  GCAL_EDIT_WINDOW_CHANNEL,
  GCAL_EVENT_SELECTION_CHANNEL,
  GCAL_GRID_SCROLL_CHANNEL,
  GCAL_VIEW_MODE_CHANNEL,
} from '../../../src/lib/constants.js';

const ACCOUNT_A = 'account_a' as AccountId;
const ACCOUNT_B = 'account_b' as AccountId;

/** The two accounts the manager is built against, injected so it never reads the file. */
const twoAccounts = () =>
  makeAccountStore([
    { id: ACCOUNT_A, name: 'Personal', partition: 'persist:magical_personal', color: '#a855f7' },
    { id: ACCOUNT_B, name: 'Work', partition: 'persist:magical_work', color: '#3b82f6' },
  ]);

const eid = (eventId: string, calendarId = 'me@work.com'): string =>
  Buffer.from(`${eventId} ${calendarId}`, 'utf8').toString('base64url');

const cached: NormalizedCalendarEvent[] = [
  {
    id: 'evt',
    calendarIds: ['me@work.com'],
    summary: 'Standup',
    webUrl: `https://www.google.com/calendar/event?eid=${eid('evt')}`,
    created: null,
    updated: null,
    startTime: new Date('2026-09-15T09:00:00Z'),
    endTime: new Date('2026-09-15T09:30:00Z'),
    isAllDay: false,
    myResponseStatus: 3,
    attendees: [],
    eventType: 0,
    reminders: 'unknown',
  },
];

/** The manager's active view, typed as the stub it is. */
function activeView(manager: AccountsManager): ViewStub {
  const view = manager.getActiveView();
  expect(view).toBeDefined();
  return view as unknown as ViewStub;
}

/** Fires the panel's selection channel at whatever view the manager built. */
function selectInActiveView(managerView: ViewStub, panelId: string | null): void {
  const handler = vi
    .mocked(ipcMain.on)
    .mock.calls.filter(([channel]) => channel === GCAL_EVENT_SELECTION_CHANNEL)
    .pop()?.[1] as (event: { sender: unknown }, payload: { eid?: string | null }) => void;
  expect(handler).toBeTypeOf('function');
  handler({ sender: managerView.webContents }, { eid: panelId });
}

describe(`AccountsManager's event-selection hand-over`, () => {
  let manager: AccountsManager;
  let onSelection: ReturnType<
    typeof vi.fn<(eid: string | undefined, accountId: AccountId) => void>
  >;

  afterAll(() => {
    fs.rmSync(TEST_USER_DATA, { recursive: true, force: true });
  });

  beforeEach(() => {
    views.length = 0;
    saveSetting('lastActiveAccountId', '');
    manager = new AccountsManager(new BaseWindow(), '/mock/preload.js', twoAccounts());
    const controller = new EventSelectionController({
      activeAccountId: () => manager.getActiveAccountId(),
      viewModeFor: (accountId) => manager.getViewMode(accountId),
      accountForSender: (sender) => manager.accountIdForWebContents(sender),
      canShare: () => true,
      shareLink: vi.fn(),
      eventsForAccount: () => cached,
    });
    manager.attachEventSelection(controller);
    onSelection = vi.fn();
    controller.onEventSelectionChanged = onSelection;
  });

  it('reads a panel selection back through the manager delegation', () => {
    selectInActiveView(activeView(manager), eid('evt'));

    expect(manager.getSelectedEventId()).toBe(eid('evt'));
    expect(manager.getSelectedEventAppLink()).toContain('magical://event?');
    expect(manager.copySelectedEventAppLink()).toBe(true);
  });

  it('announces a panel selection on the active account in real time', () => {
    selectInActiveView(activeView(manager), eid('evt'));

    expect(onSelection).toHaveBeenCalledWith(eid('evt'), ACCOUNT_A);
  });

  it('feeds the editor route event into the controller and onto the manager', () => {
    const view = activeView(manager);
    const contents = view.webContents as unknown as {
      _trigger: (ev: string, ...args: unknown[]) => void;
    };
    contents._trigger(
      'did-navigate-in-page',
      {},
      'https://calendar.google.com/calendar/u/0/r/eventedit/' + encodeURIComponent(eid('evt')),
    );

    expect(manager.getSelectedEventId()).toBe(eid('evt'));
  });

  it('announces the incoming account selection on a switch', () => {
    manager.switchAccount(ACCOUNT_B);

    expect(onSelection).toHaveBeenCalledWith(undefined, ACCOUNT_B);
  });

  it('clears an account selection when the account is removed', () => {
    selectInActiveView(activeView(manager), eid('evt'));
    expect(manager.getSelectedEventId()).toBe(eid('evt'));

    manager.removeAccount(ACCOUNT_A);

    expect(manager.getSelectedEventId()).toBeUndefined();
  });

  it('takes every window channel off ipcMain when the window disposes', () => {
    const listener = vi
      .mocked(ipcMain.on)
      .mock.calls.filter(([channel]) => channel === GCAL_EVENT_SELECTION_CHANNEL)
      .pop()?.[1];
    expect(listener).toBeTypeOf('function');
    vi.mocked(ipcMain.removeListener).mockClear();

    manager.dispose();

    expect(vi.mocked(ipcMain.removeListener).mock.calls).toEqual([
      [CALENDAR_LIST_CHANNEL, expect.any(Function)],
      [GCAL_EDIT_WINDOW_CHANNEL, expect.any(Function)],
      [GCAL_EVENT_SELECTION_CHANNEL, listener],
      [GCAL_VIEW_MODE_CHANNEL, expect.any(Function)],
      [GCAL_GRID_SCROLL_CHANNEL, expect.any(Function)],
    ]);
  });

  it('disposes the previous selection controller when another is attached', () => {
    const firstListener = vi
      .mocked(ipcMain.on)
      .mock.calls.filter(([channel]) => channel === GCAL_EVENT_SELECTION_CHANNEL)
      .pop()?.[1];
    expect(firstListener).toBeTypeOf('function');
    vi.mocked(ipcMain.removeListener).mockClear();

    const replacement = new EventSelectionController({
      activeAccountId: () => manager.getActiveAccountId(),
      viewModeFor: (accountId) => manager.getViewMode(accountId),
      accountForSender: (sender) => manager.accountIdForWebContents(sender),
      canShare: () => true,
      shareLink: vi.fn(),
      eventsForAccount: () => cached,
    });
    manager.attachEventSelection(replacement);

    expect(ipcMain.removeListener).toHaveBeenCalledWith(
      GCAL_EVENT_SELECTION_CHANNEL,
      firstListener,
    );
    const lastListener = vi
      .mocked(ipcMain.on)
      .mock.calls.filter(([channel]) => channel === GCAL_EVENT_SELECTION_CHANNEL)
      .pop()?.[1];
    expect(lastListener).not.toBe(firstListener);
  });
});
