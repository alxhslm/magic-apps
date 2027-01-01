/**
 * The `magical://` form of the event on screen, which is Copy App Link, and the other links
 * and copy/share actions on the selected event.
 *
 * Nothing on screen shows this string, and the `eid` it carries is invisible too, so the
 * item is the only way to obtain one for a Shortcut or a script. It is built by
 * `buildEventLink`, which is also what a notification banner sends, so these cases pin the
 * string rather than only checking that a link appeared.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { clipboard, ipcMain } from 'electron';
import type { ViewMode } from '../../../src/lib/calendar-routes.js';

vi.mock('electron', async () => {
  const { makeElectronStub } = await import('../../native-stubs.js');
  return makeElectronStub();
});

vi.mock('@magic-apps/core/logger', async () => {
  const { makeLoggerStub } = await import('../../native-stubs.js');
  return makeLoggerStub({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } });
});

import {
  EventSelectionController,
  type EventSelectionDeps,
} from '../../../src/main/windows/event-selection.js';
import type { NormalizedCalendarEvent } from '../../../src/lib/calendar-decoder.js';
import { GCAL_EVENT_SELECTION_CHANNEL } from '../../../src/lib/constants.js';
import { eventEid } from '../../../src/lib/event-links.js';
import type { AccountId } from '@magic-apps/core';

const ACCOUNT = 'account_a' as AccountId;
/** A fake webContents the selection channel's sender maps back to the account. */
const sender = {} as unknown as Electron.WebContents;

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

/** A controller wired to a fake window host, so the selection source can be swapped per case. */
function makeController(cached: NormalizedCalendarEvent[] = []): {
  controller: EventSelectionController;
  viewMode: { current: ViewMode };
  shareLink: ReturnType<typeof vi.fn>;
} {
  const viewMode = { current: 'calendar' as ViewMode };
  const shareLink = vi.fn();
  const deps: EventSelectionDeps = {
    activeAccountId: () => ACCOUNT,
    viewModeFor: () => viewMode.current,
    accountForSender: (candidate) => (candidate === sender ? ACCOUNT : undefined),
    canShare: () => true,
    shareLink,
    eventsForAccount: () => cached,
  };
  return { controller: new EventSelectionController(deps), viewMode, shareLink };
}

/**
 * Put an event on screen the way a detail panel does: the preload sends the panel's
 * `data-eventid` over `GCAL_EVENT_SELECTION_CHANNEL`.
 *
 * Fired through the channel rather than by calling the private recorder, so the case covers
 * the wiring a panel actually takes.
 */
function selectPanel(controller: EventSelectionController, panelId: string | null): void {
  const handler = vi
    .mocked(ipcMain.on)
    .mock.calls.filter(([channel]) => channel === GCAL_EVENT_SELECTION_CHANNEL)
    .pop()?.[1] as (event: { sender: unknown }, payload: { eid?: string | null }) => void;
  expect(handler).toBeTypeOf('function');
  handler({ sender }, { eid: panelId });
}

describe('getSelectedEventLink and getSelectedEventWebLink', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('offers the scheme a phone opens for a share, and the https address separately', () => {
    const { controller } = makeController([event()]);
    selectPanel(controller, eid('evt'));

    expect(controller.getSelectedEventLink()).toBe('googlecalendar://event?eid=' + eid('evt'));
    expect(controller.getSelectedEventWebLink()).toBe(
      'https://www.google.com/calendar/event?eid=' + eid('evt'),
    );
  });

  it('gives nothing when no event is in view', () => {
    const { controller } = makeController();
    expect(controller.getSelectedEventLink()).toBeUndefined();
    expect(controller.getSelectedEventWebLink()).toBeUndefined();
  });

  it('resolves through the cached event so an occurrence names its own slot', () => {
    const occurrence = event({
      id: 'series_20260922T090000Z',
      webUrl: `https://www.google.com/calendar/event?eid=${eid('series-instance')}`,
      seriesId: 'series',
      instanceId: 'series_20260922T090000Z',
      startTime: new Date('2026-09-22T09:00:00Z'),
      endTime: new Date('2026-09-22T09:30:00Z'),
    });
    const { controller } = makeController([occurrence]);
    selectPanel(controller, eventEid(occurrence) as string);

    expect(controller.getSelectedEventLink()).toBe(
      'googlecalendar://event?eid=' + eventEid(occurrence),
    );
  });
});

describe('getSelectedEventAppLink', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('builds the reveal link a banner would send, from the cached event', () => {
    const cached = event();
    const { controller } = makeController([cached]);
    selectPanel(controller, eid('evt'));

    const link = controller.getSelectedEventAppLink();

    expect(link).toContain('magical://event?');
    expect(link).toContain(`account=${ACCOUNT}`);
    expect(link).toContain(`eid=${encodeURIComponent(eid('evt'))}`);
    // The `at` is what lets a reveal route to the day before the chip exists.
    expect(link).toContain('at=2026-09-15T09%3A00%3A00.000Z');
  });

  it('gives nothing when no event is in view', () => {
    const { controller } = makeController();
    expect(controller.getSelectedEventAppLink()).toBeUndefined();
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
    const { controller } = makeController([occurrence]);
    // The panel is named by the chip the grid drew, which is the occurrence's own eid.
    selectPanel(controller, eventEid(occurrence) as string);

    const link = controller.getSelectedEventAppLink();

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
    const { controller } = makeController([]);
    selectPanel(controller, eid('uncached'));

    expect(controller.getSelectedEventAppLink()).toBeUndefined();
    expect(controller.copySelectedEventAppLink()).toBe(false);
  });

  it('shares a task and a working location, which do have a page', () => {
    // Checked against a live account: Google's event route opens both, landing on their panel.
    // Nothing is filtered by kind, so these behave like any event.
    const { controller } = makeController([event()]);
    selectPanel(controller, 'ttb_abc123');
    expect(controller.getSelectedEventId()).toBe('ttb_abc123');

    selectPanel(controller, '_WL_1__2__bWVAd28__abc123');
    expect(controller.getSelectedEventId()).toBe('_WL_1__2__bWVAd28__abc123');
  });

  it('shares nothing on the Tasks tab, which draws no calendar grid', () => {
    const { controller, viewMode } = makeController([event()]);
    selectPanel(controller, eid('evt'));
    expect(controller.getSelectedEventId()).toBeDefined();

    viewMode.current = 'tasks';

    expect(controller.getSelectedEventId()).toBeUndefined();
  });

  it('gives nothing for a task, which no link can open', () => {
    const { controller } = makeController();
    selectPanel(controller, 'ttb_abc123');
    expect(controller.getSelectedEventAppLink()).toBeUndefined();
  });
});

describe('copy actions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('copies the share and web links', () => {
    const { controller } = makeController([event()]);
    selectPanel(controller, eid('evt'));

    expect(controller.copySelectedEventLink()).toBe(true);
    expect(clipboard.writeText).toHaveBeenCalledWith('googlecalendar://event?eid=' + eid('evt'));

    expect(controller.copySelectedEventWebLink()).toBe(true);
    expect(clipboard.writeText).toHaveBeenCalledWith(
      'https://www.google.com/calendar/event?eid=' + eid('evt'),
    );
  });

  it('puts the local link on the clipboard', () => {
    const { controller } = makeController([event()]);
    selectPanel(controller, eid('evt'));

    expect(controller.copySelectedEventAppLink()).toBe(true);
    expect(clipboard.writeText).toHaveBeenCalledWith(expect.stringContaining('magical://event?'));
  });

  it('writes nothing when no event is in view', () => {
    const { controller } = makeController();
    expect(controller.copySelectedEventLink()).toBe(false);
    expect(controller.copySelectedEventAppLink()).toBe(false);
    expect(controller.copySelectedEventWebLink()).toBe(false);
    expect(clipboard.writeText).not.toHaveBeenCalled();
  });
});

describe('shareSelectedEvent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('opens the share picker on the event on screen', () => {
    const { controller, shareLink } = makeController([event()]);
    selectPanel(controller, eid('evt'));

    expect(controller.shareSelectedEvent()).toBe(true);
    expect(shareLink).toHaveBeenCalledWith('googlecalendar://event?eid=' + eid('evt'));
  });

  it('does nothing when no event is in view', () => {
    const { controller, shareLink } = makeController();
    expect(controller.shareSelectedEvent()).toBe(false);
    expect(shareLink).not.toHaveBeenCalled();
  });
});
