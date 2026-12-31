/**
 * The `magical://` form of the event on screen, which is Copy App Link.
 *
 * Nothing on screen shows this string, and the `eid` it carries is invisible too, so the
 * item is the only way to obtain one for a Shortcut or a script. It is built by
 * `buildEventLink`, which is also what a notification banner sends, so these cases pin the
 * string rather than only checking that a link appeared.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BaseWindow, clipboard, ipcMain } from 'electron';

const views = vi.hoisted(() => [] as import('../../native-stubs.js').ViewStub[]);

vi.mock('electron', async () => {
  const { makeElectronStub, makeWebContentsStub } = await import('../../native-stubs.js');
  return makeElectronStub({
    views,
    makeWebContents: ({ partition }) =>
      makeWebContentsStub({
        partition,
        url: 'https://calendar.google.com/calendar/r',
        overrides: {
          getTitle: vi.fn(() => 'Calendar'),
          executeJavaScript: vi.fn().mockResolvedValue(false),
        },
      }),
  });
});

vi.mock('@magic-apps/core/logger', async () => {
  const { makeLoggerStub } = await import('../../native-stubs.js');
  return makeLoggerStub({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } });
});

import { AccountsManager } from '../../../src/main/windows/accounts-manager.js';
import { makeAccountStore, makeFakeAccounts } from '../../helpers/fake-accounts.js';
import type { NormalizedCalendarEvent } from '../../../src/main/calendar-decoder.js';
import type { ViewStub, WebContentsStub } from '../../native-stubs.js';
import { GCAL_EVENT_SELECTION_CHANNEL } from '../../../src/lib/constants.js';
import { eventEid } from '../../../src/main/event-links.js';

const ACCOUNT = makeFakeAccounts()[0].id;

const eid = (eventId: string, calendarId = 'me@work.com'): string =>
  Buffer.from(`${eventId} ${calendarId}`, 'utf8').toString('base64url');

const event = (overrides: Partial<NormalizedCalendarEvent> = {}): NormalizedCalendarEvent => ({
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
  ...overrides,
});

/**
 * The active view, typed as the stub it is.
 *
 * The manager holds Electron's `WebContentsView`, but a suite gets `ViewStub`, which is
 * what can fire the navigation events the real view would.
 */
function activeView(manager: AccountsManager): ViewStub {
  const view = manager.getActiveView();
  expect(view).toBeDefined();
  return view as unknown as ViewStub;
}

/** The stub contents, which carry `_trigger` for the events a real view emits. */
function contents(manager: AccountsManager): WebContentsStub {
  return activeView(manager).webContents as unknown as WebContentsStub;
}

function makeManager(cached: NormalizedCalendarEvent[] = []): AccountsManager {
  const manager = new AccountsManager(new BaseWindow(), '/mock/preload.js', makeAccountStore());
  // The cache belongs to CalendarService; this manager only reads it.
  manager.eventsForAccount = () => cached;
  return manager;
}

/**
 * Put an event on screen the way a detail panel does: the preload sends the panel's
 * `data-eventid` over `GCAL_EVENT_SELECTION_CHANNEL`.
 *
 * Fired through the channel rather than by calling the private recorder, so the case covers
 * the wiring a panel actually takes.
 */
function selectPanel(manager: AccountsManager, panelId: string | null): void {
  const handler = vi
    .mocked(ipcMain.on)
    .mock.calls.filter(([channel]) => channel === GCAL_EVENT_SELECTION_CHANNEL)
    .pop()?.[1] as (event: { sender: unknown }, payload: { eid?: string | null }) => void;
  expect(handler).toBeTypeOf('function');
  handler({ sender: contents(manager) }, { eid: panelId });
}

describe('getSelectedEventAppLink', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('builds the reveal link a banner would send, from the cached event', () => {
    const cached = event();
    const manager = makeManager([cached]);
    selectPanel(manager, eid('evt'));

    const link = manager.getSelectedEventAppLink();

    expect(link).toContain('magical://event?');
    expect(link).toContain(`account=${ACCOUNT}`);
    expect(link).toContain(`eid=${encodeURIComponent(eid('evt'))}`);
    // The `at` is what lets a reveal route to the day before the chip exists.
    expect(link).toContain('at=2026-09-15T09%3A00%3A00.000Z');
  });

  it('gives nothing when no event is in view', () => {
    const manager = makeManager();
    expect(manager.getSelectedEventAppLink()).toBeUndefined();
  });

  it('names the occurrence on screen rather than the series instance it inherited', () => {
    // An expanded occurrence inherits the series instance's web URL, so its `at` and eid
    // have to come from its own slot for the link to open the week the user is looking at.
    const occurrence = event({
      id: 'series_20260922T090000Z',
      webUrl: `https://www.google.com/calendar/event?eid=${eid('series-instance')}`,
      seriesId: 'series',
      instanceId: 'series_20260922T090000Z',
      startTime: new Date('2026-09-22T09:00:00Z'),
      endTime: new Date('2026-09-22T09:30:00Z'),
    });
    const manager = makeManager([occurrence]);
    // The panel is named by the chip the grid drew, which is the occurrence's own eid.
    selectPanel(manager, eventEid(occurrence) as string);

    const link = manager.getSelectedEventAppLink();

    expect(link).toContain('at=2026-09-22T09%3A00%3A00.000Z');
    // The occurrence's own id, which is what the grid drew for it.
    expect(link).toContain(
      `eid=${encodeURIComponent(Buffer.from('series_20260922T090000Z me@work.com').toString('base64url'))}`,
    );
  });

  it('gives nothing for an event outside the polled window', () => {
    // Without a cached start time there is no `at`, and `openDeepLink` refuses a link that
    // cannot be placed: it reports the failure and opens nothing. Copying one would hand out
    // a link that does not work, so the item dims instead. That is why Copy App Link reads
    // this method rather than the `isEventSelected` flag the other three share.
    const manager = makeManager([]);
    selectPanel(manager, eid('uncached'));

    expect(manager.getSelectedEventAppLink()).toBeUndefined();
    expect(manager.copySelectedEventAppLink()).toBe(false);
  });

  it('shares a task and a working location, which do have a page', () => {
    // Checked against a live account: Google's event route opens both, landing on their panel.
    // Nothing is filtered by kind, so these behave like any event.
    const manager = makeManager([event()]);
    selectPanel(manager, 'ttb_abc123');
    expect(manager.getSelectedEventId()).toBe('ttb_abc123');

    selectPanel(manager, '_WL_1__2__bWVAd28__abc123');
    expect(manager.getSelectedEventId()).toBe('_WL_1__2__bWVAd28__abc123');
  });

  it('shares nothing on the Tasks tab, which draws no calendar grid', () => {
    const manager = makeManager([event()]);
    const view = contents(manager);
    view._trigger('did-navigate-in-page', {}, 'https://calendar.google.com/calendar/u/0/r/day');
    selectPanel(manager, eid('evt'));
    expect(manager.getSelectedEventId()).toBeDefined();

    view._trigger('did-navigate-in-page', {}, 'https://calendar.google.com/calendar/u/0/r/tasks');

    expect(manager.getSelectedEventId()).toBeUndefined();
  });

  it('gives nothing for a task, which no link can open', () => {
    const manager = makeManager();
    selectPanel(manager, 'ttb_abc123');
    expect(manager.getSelectedEventAppLink()).toBeUndefined();
  });
});

describe('copySelectedEventAppLink', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('puts the local link on the clipboard', () => {
    const manager = makeManager([event()]);
    selectPanel(manager, eid('evt'));

    expect(manager.copySelectedEventAppLink()).toBe(true);
    expect(clipboard.writeText).toHaveBeenCalledWith(expect.stringContaining('magical://event?'));
  });

  it('writes nothing when no event is in view', () => {
    const manager = makeManager();
    expect(manager.copySelectedEventAppLink()).toBe(false);
    expect(clipboard.writeText).not.toHaveBeenCalled();
  });
});
