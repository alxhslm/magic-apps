/**
 * What Magical's calendar owner takes from each account's own view: the calendar ids its
 * requests name, the calendar list and identity its sync response carries, the sidebar
 * rows that have painted, and a request to pop an event out into an editor window.
 */
import type { AccountId } from '@magic-apps/core';
import { describe, it, expect, vi, beforeEach, afterEach, afterAll, type Mock } from 'vitest';
import fs from 'node:fs';
import { ipcMain, session, type WebContents, type WebContentsView } from 'electron';
import { CalendarObservation } from '../../../../src/main/owners/calendar/calendar-observation.js';
import { CALENDAR_LIST_CHANNEL, GCAL_EDIT_WINDOW_CHANNEL } from '../../../../src/lib/constants.js';
import { makeAccountStore } from '../../../helpers/fake-accounts.js';
import { makeWebContentsStub, type ViewStub } from '../../../native-stubs.js';

const TEST_USER_DATA = vi.hoisted(
  () => `/tmp/magical-calendar-observation-test-${process.pid}-${Date.now()}`,
);

/** The calendar list a view reports, with one custom-coloured calendar. */
const REPORTED_CALENDARS = [
  {
    id: 'me@work.com',
    name: 'Work',
    colourIndex: null,
    colourValue: 0x03e596,
    colourKind: 1,
    defaultReminderMinutes: [10],
  },
];

const openEventEditWindow = vi.fn();
vi.mock('../../../../src/main/windows/event-edit-window', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/main/windows/event-edit-window.js')>()),
  openEventEditWindow: (options: unknown) => openEventEditWindow(options),
}));

vi.mock('electron', async () => {
  const { makeElectronStub } = await import('../../../native-stubs.js');
  const electron = makeElectronStub();
  vi.mocked(electron.app.getPath).mockReturnValue(TEST_USER_DATA);
  return electron;
});

const ACCOUNT_A = 'account_a' as AccountId;
const ACCOUNT_B = 'account_b' as AccountId;

/** A view whose page answers only the scripts a test cares about. */
function makeView(
  partition: string,
  id: number,
  url = 'https://calendar.google.com/calendar/r',
): ViewStub {
  return {
    // A real webContents carries an id, and the window resolves a sender's account by it.
    webContents: makeWebContentsStub({ partition, url, overrides: { id } }),
    setBounds: vi.fn(),
    setBackgroundColor: vi.fn(),
    setVisible: vi.fn(),
  };
}

/** The handler `ipcMain.on` registered for a channel. */
function ipcHandler(channel: string): (event: { sender: WebContents }, payload: unknown) => void {
  const handler = vi
    .mocked(ipcMain.on)
    .mock.calls.filter(([name]) => name === channel)
    .pop()?.[1] as ((event: { sender: WebContents }, payload: unknown) => void) | undefined;
  expect(handler).toBeTypeOf('function');
  return handler!;
}

const RANGE_REQUEST_FILTER = 'https://calendar.google.com/calendar/u/*/sync.*';

/**
 * The arguments each `webRequest` registration was made with.
 *
 * Electron overloads these calls, so the mock's own tuple types only the listener. A
 * registration is either `(filter, listener)`, or `(filter, null)` when it is taken off.
 */
function requestRegistrations(partition: string): [unknown, unknown?][] {
  const ses = session.fromPartition(partition);
  return (vi.mocked(ses.webRequest.onBeforeRequest) as unknown as Mock).mock.calls as [
    unknown,
    unknown?,
  ][];
}

function completedRegistrations(partition: string): [unknown, unknown?][] {
  const ses = session.fromPartition(partition);
  return (vi.mocked(ses.webRequest.onCompleted) as unknown as Mock).mock.calls as [
    unknown,
    unknown?,
  ][];
}

/** Fires the range request the calendar-id observer watches, as the account's view would. */
function fireRangeRequest(partition: string, calendarIds: string[]): void {
  const handler = requestRegistrations(partition).find(
    ([filter]) => (filter as { urls: string[] }).urls[0] === RANGE_REQUEST_FILTER,
  )?.[1] as
    ((details: unknown, callback: (response: { cancel: boolean }) => void) => void) | undefined;
  expect(handler).toBeTypeOf('function');

  const body = `f.req=${encodeURIComponent(
    JSON.stringify([[calendarIds, [null, null, 20352, 20386]]]),
  )}&cwuik=10`;
  handler!(
    {
      method: 'POST',
      url: 'https://calendar.google.com/calendar/u/0/sync.prefetcheventrange',
      uploadData: [{ bytes: Buffer.from(body) }],
    },
    () => {},
  );
}

describe('CalendarObservation', () => {
  let store: ReturnType<typeof makeAccountStore>;
  let views: Map<AccountId, ViewStub>;
  let view: ViewStub;
  let workView: ViewStub;
  let windowDestroyed: boolean;
  let onSyncMutation: Mock<(accountId: AccountId) => void>;
  let observation: CalendarObservation;

  afterAll(() => {
    fs.rmSync(TEST_USER_DATA, { recursive: true, force: true });
  });

  afterEach(() => {
    // Vitest clears calls between tests but keeps implementations, so a fake a test put on
    // a stub would still be answering in the next one.
    for (const each of views.values()) {
      vi.mocked(each.webContents.executeJavaScript).mockReset();
      vi.mocked(each.webContents.getURL).mockReset();
      vi.mocked(each.webContents.isDestroyed).mockReset();
    }
    openEventEditWindow.mockReset();
    vi.useRealTimers();
  });

  beforeEach(() => {
    windowDestroyed = false;
    store = makeAccountStore([
      {
        id: ACCOUNT_A,
        name: 'Personal',
        partition: 'persist:magical_personal',
        color: '#a855f7',
        email: 'me@work.com',
      },
      {
        id: ACCOUNT_B,
        name: 'Work',
        partition: 'persist:magical_work',
        color: '#3b82f6',
        email: 'me@home.example',
      },
    ]);
    view = makeView('persist:magical_personal', 1);
    workView = makeView('persist:magical_work', 2);
    views = new Map([
      [ACCOUNT_A, view],
      [ACCOUNT_B, workView],
    ]);
    onSyncMutation = vi.fn();
    observation = new CalendarObservation({
      store,
      viewFor: (accountId) => views.get(accountId) as unknown as WebContentsView | undefined,
      // The view is the account, as the window's own lookup has it.
      accountForSender: (sender) => {
        for (const [accountId, each] of views) {
          if ((each.webContents as unknown as WebContents).id === sender.id) return accountId;
        }
        return undefined;
      },
      windowIsDestroyed: () => windowDestroyed,
      onSyncMutation,
    });
  });

  describe('observing the calendars a view asks for', () => {
    it('records the ids a range request names on the account', () => {
      const account = store.get(ACCOUNT_A)!;
      observation.observe(account);

      fireRangeRequest(account.partition, ['me@work.com', 'team@group.calendar.google.com']);

      expect(store.get(ACCOUNT_A)?.calendarIds).toEqual([
        'me@work.com',
        'team@group.calendar.google.com',
      ]);
    });

    it('keeps what it knew when a later request names only one subscribed calendar', () => {
      const account = store.get(ACCOUNT_A)!;
      observation.observe(account);

      fireRangeRequest(account.partition, ['me@work.com']);
      fireRangeRequest(account.partition, ['en-gb.uk#holiday@group.calendar.google.com']);

      expect(store.get(ACCOUNT_A)?.calendarIds).toEqual([
        'me@work.com',
        'en-gb.uk#holiday@group.calendar.google.com',
      ]);
    });

    it('does not write the account again for a request that names nothing new', () => {
      const account = store.get(ACCOUNT_A)!;
      const changes = vi.fn();
      store.onChanged(changes);
      observation.observe(account);

      fireRangeRequest(account.partition, ['me@work.com']);
      fireRangeRequest(account.partition, ['me@work.com']);
      fireRangeRequest(account.partition, ['me@work.com']);

      expect(changes).toHaveBeenCalledTimes(1);
    });

    it('stops watching a partition once the account is forgotten', () => {
      const account = store.get(ACCOUNT_A)!;
      observation.observe(account);
      vi.mocked(session.fromPartition(account.partition).webRequest.onBeforeRequest).mockClear();

      observation.forgetAccount(ACCOUNT_A);

      // Each observer takes its own listener off the partition's session.
      const released = requestRegistrations(account.partition).filter(
        ([, listener]) => listener === null,
      );
      expect(released.length).toBe(2);
    });

    it('replaces the previous observers when the same account is observed again', () => {
      const account = store.get(ACCOUNT_A)!;
      observation.observe(account);
      vi.mocked(session.fromPartition(account.partition).webRequest.onBeforeRequest).mockClear();

      observation.observe(account);

      const released = requestRegistrations(account.partition).filter(
        ([, listener]) => listener === null,
      );
      expect(released.length).toBe(2);
    });

    it("asks for a sooner poll when the account view's own sync mutation lands", () => {
      const account = store.get(ACCOUNT_A)!;
      observation.observe(account);
      const onCompleted = completedRegistrations(account.partition).find(
        ([, listener]) => typeof listener === 'function',
      )?.[1] as
        | ((details: { webContentsId?: number; method: string; statusCode: number }) => void)
        | undefined;

      onCompleted?.({ webContentsId: 7, method: 'POST', statusCode: 200 });

      expect(onSyncMutation).toHaveBeenCalledWith(ACCOUNT_A);
    });
  });

  describe("learning the calendar list from a view's own sync response", () => {
    beforeEach(() => {
      observation.receiveCalendarList();
    });

    it('adds the reported calendars to the account, with the colour Google paints', () => {
      ipcHandler(CALENDAR_LIST_CHANNEL)(
        { sender: view.webContents as unknown as WebContents },
        REPORTED_CALENDARS,
      );

      const account = store.get(ACCOUNT_A);
      expect(account?.calendars).toEqual([
        {
          id: 'me@work.com',
          name: 'Work',
          color: '#03E596',
          defaultReminderMinutes: [10],
        },
      ]);
      expect(account?.calendarIds).toEqual(['me@work.com']);
    });

    it('records the identity the response carries beside the calendars', () => {
      ipcHandler(CALENDAR_LIST_CHANNEL)(
        { sender: view.webContents as unknown as WebContents },
        { calendars: REPORTED_CALENDARS, gaiaId: '1234567890', apiKey: 'AIza-not-a-real-key' },
      );

      const account = store.get(ACCOUNT_A);
      expect(account?.gaiaId).toBe('1234567890');
      expect(account?.apiKey).toBe('AIza-not-a-real-key');
    });

    it('leaves the account alone for a message from a view it does not know', () => {
      const stranger = makeWebContentsStub({
        partition: 'persist:magical_other',
        overrides: { id: 9 },
      });

      ipcHandler(CALENDAR_LIST_CHANNEL)(
        { sender: stranger as unknown as WebContents },
        REPORTED_CALENDARS,
      );

      expect(store.get(ACCOUNT_A)?.calendars).toBeUndefined();
    });

    it('writes nothing when the same list arrives twice', () => {
      const changes = vi.fn();
      store.onChanged(changes);
      const event = { sender: view.webContents as unknown as WebContents };

      ipcHandler(CALENDAR_LIST_CHANNEL)(event, REPORTED_CALENDARS);
      ipcHandler(CALENDAR_LIST_CHANNEL)(event, REPORTED_CALENDARS);

      expect(changes).toHaveBeenCalledTimes(1);
    });
  });

  describe('opening an editor window for a popout request', () => {
    beforeEach(() => {
      observation.receivePopoutRequests();
    });

    it('opens the editor on the partition and index of the account that asked', () => {
      ipcHandler(GCAL_EDIT_WINDOW_CHANNEL)(
        { sender: workView.webContents as unknown as WebContents },
        { eid: 'abc123 me@home.example' },
      );

      expect(openEventEditWindow).toHaveBeenCalledWith(
        expect.objectContaining({
          eid: 'abc123 me@home.example',
          partition: 'persist:magical_work',
          accountIndex: 1,
          email: 'me@home.example',
        }),
      );
    });

    it('gives the first account in the list index 0', () => {
      ipcHandler(GCAL_EDIT_WINDOW_CHANNEL)(
        { sender: view.webContents as unknown as WebContents },
        { eid: 'abc123 me@work.com' },
      );

      expect(openEventEditWindow).toHaveBeenCalledWith(
        expect.objectContaining({
          partition: 'persist:magical_personal',
          accountIndex: 0,
        }),
      );
    });

    it('skips an id Google will not load rather than opening an empty window', () => {
      ipcHandler(GCAL_EDIT_WINDOW_CHANNEL)(
        { sender: view.webContents as unknown as WebContents },
        { eid: 'ttb_task123' },
      );

      expect(openEventEditWindow).not.toHaveBeenCalled();
    });

    it('ignores a popout request from a view it does not know', () => {
      const stranger = makeWebContentsStub({
        partition: 'persist:magical_other',
        overrides: { id: 9 },
      });

      ipcHandler(GCAL_EDIT_WINDOW_CHANNEL)(
        { sender: stranger as unknown as WebContents },
        { eid: 'abc123 me@work.com' },
      );

      expect(openEventEditWindow).not.toHaveBeenCalled();
    });
  });

  describe('the channels it registers', () => {
    it('takes both listeners off ipcMain on dispose', () => {
      observation.receiveCalendarList();
      observation.receivePopoutRequests();
      const registered = new Map<string, unknown>();
      for (const [channel, listener] of vi.mocked(ipcMain.on).mock.calls) {
        if (channel === CALENDAR_LIST_CHANNEL || channel === GCAL_EDIT_WINDOW_CHANNEL) {
          registered.set(channel, listener);
        }
      }
      expect(registered.size).toBe(2);

      observation.dispose();

      for (const channel of [CALENDAR_LIST_CHANNEL, GCAL_EDIT_WINDOW_CHANNEL]) {
        expect(ipcMain.removeListener).toHaveBeenCalledWith(channel, registered.get(channel));
      }
    });
  });

  // `did-finish-load` is the document settling, not the sidebar painting. A read that finds
  // no rows is a sidebar that has not drawn yet, and an empty read used to return early and
  // never look again, which lost Birthdays and Tasks for the whole session.
  describe('waiting for the sidebar to paint before reading it', () => {
    const birthdays = [
      { id: 'cal-birthdays@group.calendar.google.com', name: 'Birthdays', color: '#123456' },
    ];

    it('keeps looking until the sidebar has drawn its rows', async () => {
      vi.useFakeTimers();
      let reads = 0;
      vi.mocked(view.webContents.executeJavaScript).mockImplementation(() => {
        reads += 1;
        return Promise.resolve(reads < 3 ? [] : birthdays);
      });
      vi.mocked(view.webContents.getURL).mockReturnValue(
        'https://calendar.google.com/calendar/u/0/r/day/2026/12/5',
      );
      const changes = vi.fn();
      store.onChanged(changes);

      const done = observation.syncCalendarMetadataAfterPaint(ACCOUNT_A);
      await vi.advanceTimersByTimeAsync(2000);
      await done;

      expect(reads).toBe(3);
      expect(changes).toHaveBeenCalled();
      expect(store.get(ACCOUNT_A)?.calendars).toEqual(birthdays);
    });

    it('gives up on a sidebar that never draws rather than reading forever', async () => {
      vi.useFakeTimers();
      const read = vi.mocked(view.webContents.executeJavaScript);
      read.mockResolvedValue([]);
      vi.mocked(view.webContents.getURL).mockReturnValue(
        'https://calendar.google.com/calendar/u/0/r/day/2026/12/5',
      );

      const done = observation.syncCalendarMetadataAfterPaint(ACCOUNT_A);
      await vi.advanceTimersByTimeAsync(5000);
      await done;

      // Five looks over 3.75s: further than the single 2.5s wait reached, and it stops.
      expect(read).toHaveBeenCalledTimes(5);
    });

    it('stops once the page is no longer a Calendar page', async () => {
      vi.useFakeTimers();
      const read = vi.mocked(view.webContents.executeJavaScript);
      read.mockResolvedValue([]);
      vi.mocked(view.webContents.getURL).mockReturnValue('https://calendar.google.com/');

      const done = observation.syncCalendarMetadataAfterPaint(ACCOUNT_A);
      await vi.advanceTimersByTimeAsync(5000);
      await done;

      // One look, then the URL says there is no sidebar to wait for.
      expect(read).toHaveBeenCalledTimes(1);
    });

    it('does not stack a second read when a reload arrives mid-wait', async () => {
      vi.useFakeTimers();
      const read = vi.mocked(view.webContents.executeJavaScript);
      let finishFirstRead!: (rows: unknown) => void;
      read.mockReturnValueOnce(new Promise((resolve) => (finishFirstRead = resolve)));
      read.mockResolvedValue(birthdays);
      vi.mocked(view.webContents.getURL).mockReturnValue(
        'https://calendar.google.com/calendar/u/0/r/day/2026/12/5',
      );

      const first = observation.syncCalendarMetadataAfterPaint(ACCOUNT_A);
      const second = observation.syncCalendarMetadataAfterPaint(ACCOUNT_A);
      await second;
      finishFirstRead([]);
      await vi.advanceTimersByTimeAsync(2000);
      await first;

      // The second call returns without reading: the first is still waiting for its paint.
      expect(read).toHaveBeenCalledTimes(2);
    });
  });

  // Closing the main window while a read is awaiting its DOM scrape must not write to disk
  // once the window or the view has gone.
  describe('a metadata read that lands after the window has gone', () => {
    it('writes nothing when the window is already destroyed', async () => {
      windowDestroyed = true;
      // A row the sidebar would have given, so the destroyed window is what stops the write.
      vi.mocked(view.webContents.executeJavaScript).mockResolvedValue([
        { id: 'cal-new@group.calendar.google.com', name: 'New Cal', color: '#123456' },
      ]);
      const changes = vi.fn();
      store.onChanged(changes);

      expect(await observation.syncCalendarMetadata(ACCOUNT_A)).toBe(false);
      expect(changes).not.toHaveBeenCalled();
    });

    it('writes nothing when the window closes while the scrape is in flight', async () => {
      let resolveScrape!: (value: unknown) => void;
      vi.mocked(view.webContents.executeJavaScript).mockReturnValue(
        new Promise((resolve) => {
          resolveScrape = resolve;
        }),
      );
      const changes = vi.fn();
      store.onChanged(changes);

      const sync = observation.syncCalendarMetadata(ACCOUNT_A);
      windowDestroyed = true;
      resolveScrape([
        { id: 'cal-new@group.calendar.google.com', name: 'New Cal', color: '#123456' },
      ]);
      await sync;

      expect(changes).not.toHaveBeenCalled();
    });

    it('writes nothing when the view is destroyed while the scrape is in flight', async () => {
      let resolveScrape!: (value: unknown) => void;
      vi.mocked(view.webContents.executeJavaScript).mockReturnValue(
        new Promise((resolve) => {
          resolveScrape = resolve;
        }),
      );
      const changes = vi.fn();
      store.onChanged(changes);

      const sync = observation.syncCalendarMetadata(ACCOUNT_A);
      vi.mocked(view.webContents.isDestroyed).mockReturnValue(true);
      resolveScrape([
        { id: 'cal-new@group.calendar.google.com', name: 'New Cal', color: '#123456' },
      ]);
      await sync;

      expect(changes).not.toHaveBeenCalled();
    });
  });
});
