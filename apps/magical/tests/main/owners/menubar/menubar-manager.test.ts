import type { AccountId } from '@magic-apps/core';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { CalendarAccount } from '../../../../src/main/owners/accounts/accounts.js';
import type { NormalizedCalendarEvent } from '../../../../src/main/calendar-decoder.js';
import type { SerializedTrayPayload } from '../../../../src/main/tray-payload.js';
import type { Mock } from 'vitest';

import * as nativeAddon from '../../../../src/main/native/native-addon.js';

const mockPushTray = vi.mocked(nativeAddon.pushTray);
const mockShowTray = vi.mocked(nativeAddon.showTray);
const mockHideTray = vi.mocked(nativeAddon.hideTray);
const mockShellOpenExternal = vi.fn();
const mockAppQuit = vi.fn();
const mockSaveSetting = vi.fn();
const mockLoadSettings = vi.fn().mockReturnValue({
  isCalendarCollapsed: false,
  menuBarDisplayMode: 'nextEvent',
  showMenuBarAccountColor: true,
  hiddenCalendarIds: [],
  showCompletedTasks: false,
  showDeclinedEvents: true,
});

vi.mock('electron', async () => {
  const { makeElectronStub } = await import('../../../native-stubs.js');
  const electron = makeElectronStub();
  vi.mocked(electron.app.quit).mockImplementation(() => mockAppQuit());
  vi.mocked(electron.shell.openExternal).mockImplementation((url: string) =>
    mockShellOpenExternal(url),
  );
  return electron;
});

vi.mock('../../../../src/main/native/native-addon.js', async () => {
  const { makeAddonStub } = await import('../../../native-stubs.js');
  return makeAddonStub();
});

const mockLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

vi.mock('@magic-apps/core/logger', async () => {
  const { makeLoggerStub } = await import('../../../native-stubs.js');
  return makeLoggerStub({ logger: mockLog });
});

const mockBuildWidgetCache = vi.fn().mockReturnValue({ updatedAt: 0, events: [], densityDots: {} });
const mockWriteWidgetCache = vi.fn().mockReturnValue(false);
const mockReloadNativeWidgets = vi.fn();
const mockAppGroupContainerPath = vi.fn().mockReturnValue(null);

const mockSettings = {
  loadSettings: mockLoadSettings,
  saveSetting: mockSaveSetting,
};
const mockWidgetCache = {
  buildWidgetCache: mockBuildWidgetCache,
  writeWidgetCache: mockWriteWidgetCache,
  reloadNativeWidgets: mockReloadNativeWidgets,
  appGroupContainerPath: mockAppGroupContainerPath,
};

const { MenuBarManager } = await import('../../../../src/main/owners/menubar/menubar-manager.js');

describe('MenuBarManager', () => {
  let manager: InstanceType<typeof MenuBarManager>;
  let mockWindow: { show: ReturnType<typeof vi.fn>; focus: ReturnType<typeof vi.fn> };
  let mockAccountsManager: {
    [member: string]: Mock;
    switchAccount: Mock;
    openInAccount: Mock;
    getActiveAccountId: Mock;
    revealEvent: Mock;
  };
  let mockCalendarService: {
    [member: string]: Mock;
    answerRsvp: Mock;
    deleteEvent: Mock;
    setTaskCompleted: Mock;
    pendingByAccount: Mock;
    openDeepLink: Mock;
    joinCall: Mock;
    ensureRange: Mock;
    refreshIfStale: Mock;
    pollNow: Mock;
    findEvent: Mock;
  };
  let mockOnNewEvent: Mock<(accountId?: string) => void>;
  let mockOnOpenSettings: Mock<() => void>;
  let mockOnOpenApp: Mock<(accountId?: string) => void>;
  let mockOnSearch: Mock<(query: string, accountId?: string) => void>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-16T12:00:00Z'));
    mockWindow = { show: vi.fn(), focus: vi.fn() };
    mockAccountsManager = {
      switchAccount: vi.fn(),
      openInAccount: vi.fn(),
      getActiveAccountId: vi.fn().mockReturnValue('acc_work'),
      revealEvent: vi.fn().mockResolvedValue('revealed'),
    };
    mockCalendarService = {
      answerRsvp: vi.fn().mockResolvedValue('ok'),
      deleteEvent: vi.fn().mockResolvedValue(true),
      setTaskCompleted: vi.fn().mockResolvedValue(true),
      pendingByAccount: vi.fn().mockReturnValue(new Map()),
      openDeepLink: vi.fn().mockReturnValue(true),
      joinCall: vi.fn().mockResolvedValue(undefined),
      ensureRange: vi.fn().mockResolvedValue(undefined),
      refreshIfStale: vi.fn(),
      pollNow: vi.fn(),
      findEvent: vi.fn(),
    };
    mockOnNewEvent = vi.fn<(accountId?: string) => void>();
    mockOnOpenSettings = vi.fn<() => void>();
    mockOnOpenApp = vi.fn<(accountId?: string) => void>();
    mockOnSearch = vi.fn<(query: string, accountId?: string) => void>();

    manager = new MenuBarManager(
      () => mockWindow as never,
      () => mockAccountsManager as never,
      () => mockCalendarService as never,
      mockSettings,
      mockWidgetCache,
      mockOnNewEvent,
      mockOnOpenSettings,
      mockOnOpenApp,
      mockOnSearch,
    );
  });

  it('creates the tray and pushes initial update', () => {
    manager.createTray();
    expect(manager.isCreated()).toBe(true);
    expect(mockShowTray).toHaveBeenCalledWith(expect.any(Function));
  });

  it('handles an event the popover raises through the callback it registered', () => {
    manager.createTray();
    const onEvent = mockShowTray.mock.calls[0][0] as (method: string, params: unknown) => void;

    onEvent('tray.quit', {});

    expect(mockAppQuit).toHaveBeenCalled();
  });

  it('passes activeAccountId in tray.update', () => {
    manager.createTray();
    expect(mockPushTray).toHaveBeenCalledWith(
      expect.objectContaining({ activeAccountId: 'acc_work' }),
    );
  });

  it('destroys the tray when requested', () => {
    manager.createTray();
    manager.destroyTray();
    expect(manager.isCreated()).toBe(false);
    expect(mockHideTray).toHaveBeenCalled();
  });

  it('serializes events with their calendar’s colour and pending RSVP counts', () => {
    // The count is the calendar service's, not the tray's own tally of the event cache:
    // one pile, one counter, so the popover cannot drift from the Dock badge.
    mockCalendarService.pendingByAccount.mockReturnValue(new Map([['acc_work' as AccountId, 1]]));
    manager.createTray();

    const accounts: CalendarAccount[] = [
      {
        id: 'acc_work' as AccountId,
        name: 'Work',
        color: '#039be5',
        partition: 'persist:magical_work',
        email: 'work@example.com',
        calendars: [{ id: 'cal_work', name: 'Team Standup', color: '#7cb342' }],
      },
    ];

    const now = new Date('2026-09-16T14:00:00Z');
    const later = new Date('2026-09-16T15:00:00Z');

    const events: NormalizedCalendarEvent[] = [
      {
        id: 'event_1',
        calendarIds: ['cal_work'],
        calendarName: 'Team Standup',
        summary: 'Daily Sprint',
        webUrl: 'https://calendar.google.com/calendar/r/eventedit/123',
        created: now,
        updated: now,
        startTime: now,
        endTime: later,
        isAllDay: false,
        attendees: [],
        myResponseStatus: 0, // Needs action / unread RSVP
        conferenceUrl: 'https://meet.google.com/abc-defg-hij',
        reminders: [],
        eventType: 0,
      },
    ];

    const eventsMap = new Map<AccountId, NormalizedCalendarEvent[]>([
      ['acc_work' as AccountId, events],
    ]);

    manager.updateAccounts(accounts);
    manager.updateEvents(eventsMap);

    expect(mockPushTray).toHaveBeenCalledWith(
      expect.objectContaining({
        accounts: [
          {
            id: 'acc_work',
            name: 'Work',
            color: '#039be5',
            email: 'work@example.com',
            unreadCount: 1,
            needsAuth: false,
          },
        ],
        events: [
          expect.objectContaining({
            id: 'event_1',
            accountId: 'acc_work',
            calendarIds: ['cal_work'],
            calendarName: 'Team Standup',
            summary: 'Daily Sprint',
            colorHex: '#7cb342',
            myResponseStatus: 0,
            startTime: now.getTime(),
            endTime: later.getTime(),
          }),
        ],
        isCalendarCollapsed: false,
        isOffline: false,
      }),
    );
  });

  it('handles tray.openApp by focusing existing window or recreating if closed', () => {
    manager.handleEvent('tray.openApp', {});
    expect(mockWindow.show).toHaveBeenCalled();
    expect(mockWindow.focus).toHaveBeenCalled();

    // When window is null
    const closedManager = new MenuBarManager(
      () => null,
      () => null,
      () => null,
      mockSettings,
      mockWidgetCache,
      mockOnNewEvent,
      mockOnOpenSettings,
      mockOnOpenApp,
    );
    closedManager.handleEvent('tray.openApp', {});
    expect(mockOnOpenApp).toHaveBeenCalled();
  });

  it('switches the account in place in the popover when there is a window', () => {
    manager.handleEvent('tray.showAccount', { accountId: 'acc_work' });

    expect(mockAccountsManager.switchAccount).toHaveBeenCalledWith('acc_work');
    expect(mockWindow.show).toHaveBeenCalled();
    expect(mockOnOpenApp).not.toHaveBeenCalled();
  });

  it('opens the window on the account when the popover row arrives with no window', () => {
    // No manager to switch with, so the window is opened on that account.
    const closedManager = new MenuBarManager(
      () => null,
      () => null,
      () => null,
      mockSettings,
      mockWidgetCache,
      mockOnNewEvent,
      mockOnOpenSettings,
      mockOnOpenApp,
    );

    closedManager.handleEvent('tray.showAccount', { accountId: 'acc_work' });

    expect(mockOnOpenApp).toHaveBeenCalledWith('acc_work');
  });

  it('forwards the menu bar display settings the status item renders the title from', () => {
    manager.createTray();

    expect(mockPushTray).toHaveBeenCalledWith(
      expect.objectContaining({ menuBarDisplayMode: 'nextEvent', showMenuBarAccountColor: true }),
    );
  });

  it('sends the colour off when the user turns it off', () => {
    manager.createTray();
    mockLoadSettings.mockReturnValueOnce({
      isCalendarCollapsed: false,
      menuBarDisplayMode: 'nextEvent',
      showMenuBarAccountColor: false,
    });

    manager.pushUpdate();

    expect(mockPushTray).toHaveBeenLastCalledWith(
      expect.objectContaining({ showMenuBarAccountColor: false }),
    );
  });

  it('colours an invitation by the calendar it sits on, not the account', () => {
    // An invitation the user accepted sits on their primary calendar, and that is the
    // colour Google paints it — not the organiser's calendar, and not the account's.
    manager.createTray();
    manager.updateAccounts([
      {
        id: 'acc_work' as AccountId,
        name: 'Work',
        color: '#3b82f6',
        partition: 'persist:magical_work',
        email: 'work@example.com',
        calendars: [{ id: 'work@example.com', name: 'Alex', color: '#039be5' }],
      },
    ]);

    manager.updateEvents(
      new Map([
        [
          'acc_work' as AccountId,
          [
            {
              id: 'their_standup',
              calendarIds: ['work@example.com'],
              summary: 'Their standup',
              startTime: new Date('2026-09-16T09:00:00Z'),
              endTime: new Date('2026-09-16T09:15:00Z'),
              isAllDay: false,
              myResponseStatus: 3,
              organizerEmail: 'organiser@example.com',
            } as NormalizedCalendarEvent,
          ],
        ],
      ]),
    );

    expect(mockPushTray).toHaveBeenLastCalledWith(
      expect.objectContaining({
        events: [expect.objectContaining({ id: 'their_standup', colorHex: '#039be5' })],
      }),
    );
  });

  it('falls back to the account colour only for a calendar nothing has ever named', () => {
    // The last resort, and the thing to watch: an account whose view has never been
    // scraped has no colour for any calendar, so every event takes the account's.
    manager.createTray();
    manager.updateAccounts([
      {
        id: 'acc_work' as AccountId,
        name: 'Work',
        color: '#3b82f6',
        partition: 'persist:magical_work',
        email: 'work@example.com',
      },
    ]);

    manager.updateEvents(
      new Map([
        [
          'acc_work' as AccountId,
          [
            {
              id: 'unknown_cal_event',
              calendarIds: ['never_seen@group.calendar.google.com'],
              summary: 'Their standup',
              startTime: new Date('2026-09-16T09:00:00Z'),
              endTime: new Date('2026-09-16T09:15:00Z'),
              isAllDay: false,
              myResponseStatus: 3,
            } as NormalizedCalendarEvent,
          ],
        ],
      ]),
    );

    expect(mockPushTray).toHaveBeenLastCalledWith(
      expect.objectContaining({
        events: [expect.objectContaining({ id: 'unknown_cal_event', colorHex: '#3b82f6' })],
      }),
    );
  });

  it('reports the calendar service\u2019s count, not its own reading of the cache', () => {
    // The service drops an invitation the moment it is answered from a banner; the cache
    // keeps `needsAction` until the next poll. Counting the cache here is how the popover
    // and the Dock badge came to disagree.
    mockCalendarService.pendingByAccount.mockReturnValue(new Map([['acc_work' as AccountId, 0]]));
    manager.createTray();
    manager.updateAccounts([
      {
        id: 'acc_work' as AccountId,
        name: 'Work',
        color: '#039be5',
        partition: 'persist:magical_work',
        email: 'work@example.com',
      },
    ]);

    const start = new Date('2026-09-16T14:00:00Z');
    manager.updateEvents(
      new Map([
        [
          'acc_work' as AccountId,
          [
            {
              id: 'stale_invite',
              calendarIds: ['work@example.com'],
              summary: 'Already answered',
              startTime: start,
              endTime: new Date('2026-09-16T15:00:00Z'),
              isAllDay: false,
              myResponseStatus: 0,
            } as NormalizedCalendarEvent,
          ],
        ],
      ]),
    );

    expect(mockPushTray).toHaveBeenLastCalledWith(
      expect.objectContaining({
        accounts: [expect.objectContaining({ id: 'acc_work', unreadCount: 0 })],
      }),
    );
  });

  it('handles tray.openQuickAdd and forwards accountId', () => {
    manager.handleEvent('tray.openQuickAdd', { accountId: 'acc_personal' });
    expect(mockOnNewEvent).toHaveBeenCalledWith('acc_personal');
  });

  it('handles tray.search by forwarding query and accountId to onSearch', () => {
    manager.handleEvent('tray.search', { query: 'standup', accountId: 'acc_work' });
    expect(mockOnSearch).toHaveBeenCalledWith('standup', 'acc_work');
  });

  it('ignores tray.search with an empty query', () => {
    manager.handleEvent('tray.search', { query: '', accountId: 'acc_work' });
    expect(mockOnSearch).not.toHaveBeenCalled();
  });

  it('forwards tray.refresh to a poll now and tray.popoverOpened to a stale refresh', () => {
    manager.handleEvent('tray.refresh', {});
    expect(mockCalendarService.pollNow).toHaveBeenCalled();

    manager.handleEvent('tray.popoverOpened', {});
    expect(mockCalendarService.refreshIfStale).toHaveBeenCalled();
  });

  it('keeps the window it widened when the popover is reopened', () => {
    manager.createTray();
    manager.updateAccounts([
      {
        id: 'acc_work' as AccountId,
        name: 'Work',
        color: '#039be5',
        partition: 'persist:work',
        email: 'work@example.com',
      },
    ]);
    manager.updateEvents(
      new Map([
        [
          'acc_work' as AccountId,
          [
            {
              id: 'july',
              calendarIds: ['work@example.com'],
              summary: 'July standup',
              created: null,
              updated: null,
              startTime: new Date('2027-07-06T10:00:00Z'),
              endTime: new Date('2027-07-06T11:00:00Z'),
              isAllDay: false,
              eventType: 0,
              attendees: [],
              myResponseStatus: 1,
              reminders: [],
              webUrl: '',
            } as NormalizedCalendarEvent,
          ],
        ],
      ]),
    );

    // Paged to July, which widened the window past its default 60 days ahead.
    manager.handleEvent('tray.ensureRange', {
      targetDateMs: new Date('2027-07-06T12:00:00Z').getTime(),
    });
    const widened = mockPushTray.mock.calls.at(-1)?.[0] as SerializedTrayPayload;
    expect(widened.events.map((e) => e.summary)).toContain('July standup');

    // Reopening used to reset the window, dropping the agenda back to its default slice and
    // hiding the month the user had just paged to. The reset only showed on the next push, which
    // is what the poll after it would have done.
    manager.handleEvent('tray.popoverOpened', {});
    manager.pushUpdate();
    const reopened = mockPushTray.mock.calls.at(-1)?.[0] as SerializedTrayPayload;
    expect(reopened.events.map((e) => e.summary)).toContain('July standup');
  });

  it('opens an external link from tray.openUrl and rejects non-http schemes', () => {
    const openExternalLink = vi.fn();
    (mockCalendarService as Record<string, unknown>).openExternalLink = openExternalLink;

    manager.handleEvent('tray.openUrl', {
      url: 'https://www.google.com/maps/search/?api=1&query=London',
      accountId: 'acc_work',
    });
    expect(openExternalLink).toHaveBeenCalledWith(
      'https://www.google.com/maps/search/?api=1&query=London',
      'acc_work',
    );

    manager.handleEvent('tray.openUrl', { url: 'javascript:alert(1)', accountId: 'acc_work' });
    manager.handleEvent('tray.openUrl', { url: 'file:///etc/passwd', accountId: 'acc_work' });
    expect(openExternalLink).toHaveBeenCalledTimes(1);
  });

  it('handles tray.openSettings', () => {
    manager.handleEvent('tray.openSettings', {});
    expect(mockOnOpenSettings).toHaveBeenCalled();
  });

  it('handles tray.quit', () => {
    manager.handleEvent('tray.quit', {});
    expect(mockAppQuit).toHaveBeenCalled();
  });

  it('hands a call to the calendar service with its account and event, rather than opening it itself', () => {
    // The service is where `alwaysJoinInBrowser` is read. Rewriting the URL here instead
    // left the preference working on a notification banner and nowhere else.
    manager.handleEvent('tray.joinCall', {
      url: 'https://zoom.us/j/123456789',
      accountId: 'acc_work',
    });

    expect(mockCalendarService.joinCall).toHaveBeenCalledWith(
      'https://zoom.us/j/123456789',
      'acc_work',
    );
    expect(mockShellOpenExternal).not.toHaveBeenCalled();
  });

  it('drops a call join that names no account rather than opening the browser itself', () => {
    manager.handleEvent('tray.joinCall', {
      url: 'https://meet.google.com/abc-defg-hij',
      accountId: '',
    });

    expect(mockCalendarService.joinCall).not.toHaveBeenCalled();
    expect(mockShellOpenExternal).not.toHaveBeenCalled();
  });

  it('asks for the two months either side of the date the agenda scrolled to', () => {
    // The popover sends the date it needs; the 60 days around it are chosen here. The
    // service reads the request against the poll's own window and fetches only what falls
    // outside it, so asking for too little is what leaves the agenda ending in nothing.
    manager.handleEvent('tray.ensureRange', {
      targetDateMs: new Date('2027-06-15T12:00:00Z').getTime(),
    });

    const [start, end] = mockCalendarService.ensureRange.mock.lastCall as [Date, Date];
    const day = (d: Date) => d.toISOString().slice(0, 10);
    expect(day(start)).toBe('2027-04-16');
    expect(day(end)).toBe('2027-08-14');
  });

  it('ignores a range request carrying no usable date', () => {
    manager.handleEvent('tray.ensureRange', { targetDateMs: 'soon' });
    expect(mockCalendarService.ensureRange).not.toHaveBeenCalled();
  });

  it('drops an event whose timestamps are not a date, rather than pushing it', () => {
    // A tuple that decoded into a NaN or a year outside the calendar century would land
    // in the agenda as 1970 or 275760, and the mini-month's density dots with it.
    manager.createTray();
    manager.updateAccounts([
      {
        id: 'acc_work' as AccountId,
        name: 'Work',
        color: '#039be5',
        partition: 'persist:magical_work',
        email: 'work@example.com',
      },
    ]);

    const good = {
      id: 'good',
      calendarIds: ['work@example.com'],
      summary: 'Real meeting',
      startTime: new Date('2026-09-16T09:00:00Z'),
      endTime: new Date('2026-09-16T10:00:00Z'),
      isAllDay: false,
      myResponseStatus: 3,
    } as NormalizedCalendarEvent;

    manager.updateEvents(
      new Map([
        [
          'acc_work' as AccountId,
          [
            good,
            { ...good, id: 'nan', startTime: new Date('nonsense'), endTime: new Date('nonsense') },
            {
              ...good,
              id: 'before_1900',
              startTime: new Date('1823-04-01T09:00:00Z'),
              endTime: new Date('1823-04-01T10:00:00Z'),
            },
          ],
        ],
      ]),
    );

    expect(mockPushTray).toHaveBeenLastCalledWith(
      expect.objectContaining({ events: [expect.objectContaining({ id: 'good' })] }),
    );
  });

  it('persists the calendars hidden in the popover, each with its account', () => {
    manager.handleEvent('tray.setHiddenCalendars', {
      hiddenCalendars: [
        { accountId: 'acc_1', calendarId: 'cal_family' },
        { accountId: 'acc_1', calendarId: 'cal_holidays' },
      ],
    });

    expect(mockSaveSetting).toHaveBeenCalledWith('hiddenCalendars', [
      { accountId: 'acc_1', calendarId: 'cal_family' },
      { accountId: 'acc_1', calendarId: 'cal_holidays' },
    ]);
  });

  it('bumps the filter revision so the sidebar knows the popover changed it', () => {
    const onChange = vi.fn();
    manager.onHiddenCalendarsChanged = onChange;

    manager.handleEvent('tray.setHiddenCalendars', {
      hiddenCalendars: [{ accountId: 'acc_1', calendarId: 'cal_family' }],
    });

    expect(mockSaveSetting).toHaveBeenCalledWith('hiddenCalendarsRevision', 1);
    expect(onChange).toHaveBeenCalledWith([{ accountId: 'acc_1', calendarId: 'cal_family' }]);
  });

  it('notifies the sidebar when the popover toggles completed tasks', () => {
    const onChange = vi.fn();
    manager.onShowCompletedTasksChanged = onChange;

    manager.handleEvent('tray.setShowCompletedTasks', { showCompletedTasks: false });

    expect(mockSaveSetting).toHaveBeenCalledWith('showCompletedTasks', false);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('notifies the sidebar when the popover toggles declined events', () => {
    const onChange = vi.fn();
    manager.onShowDeclinedEventsChanged = onChange;

    manager.handleEvent('tray.setShowDeclinedEvents', { showDeclinedEvents: false });

    expect(mockSaveSetting).toHaveBeenCalledWith('showDeclinedEvents', false);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('sends the filter revision with the tray payload', () => {
    mockLoadSettings.mockReturnValue({
      isCalendarCollapsed: false,
      menuBarDisplayMode: 'nextEvent',
      showMenuBarAccountColor: true,
      hiddenCalendars: [{ accountId: 'acc_1', calendarId: 'cal_family' }],
      hiddenCalendarsRevision: 7,
      showCompletedTasks: false,
      showDeclinedEvents: false,
    });

    manager.createTray();

    expect(mockPushTray).toHaveBeenLastCalledWith(
      expect.objectContaining({ hiddenCalendarsRevision: 7, showDeclinedEvents: false }),
    );
  });

  it('sends only the filter fields for a live toggle', () => {
    mockLoadSettings.mockReturnValue({
      hiddenCalendars: [{ accountId: 'acc_1', calendarId: 'cal_family' }],
      hiddenCalendarsRevision: 8,
      showCompletedTasks: false,
      showDeclinedEvents: false,
    });
    manager.createTray();
    mockPushTray.mockClear();
    mockShowTray.mockClear();
    mockHideTray.mockClear();

    manager.pushFilterUpdate();

    const payload = mockPushTray.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(payload.hiddenCalendarsRevision).toBe(8);
    expect(payload.showCompletedTasks).toBe(false);
    expect(payload.showDeclinedEvents).toBe(false);
    expect(payload).not.toHaveProperty('events');
  });

  it('drops an entry that does not name both an account and a calendar', () => {
    manager.handleEvent('tray.setHiddenCalendars', {
      hiddenCalendars: [
        { accountId: 'acc_1', calendarId: 'cal_family' },
        { calendarId: 'cal_no_account' },
        42,
        null,
      ],
    });

    expect(mockSaveSetting).toHaveBeenCalledWith('hiddenCalendars', [
      { accountId: 'acc_1', calendarId: 'cal_family' },
    ]);
  });

  it('sends the hidden calendars back to the app, so a restart keeps the filter', () => {
    mockLoadSettings.mockReturnValue({
      isCalendarCollapsed: false,
      menuBarDisplayMode: 'nextEvent',
      showMenuBarAccountColor: true,
      hiddenCalendars: [{ accountId: 'acc_1', calendarId: 'cal_family' }],
    });
    manager.createTray();

    expect(mockPushTray).toHaveBeenLastCalledWith(
      expect.objectContaining({
        hiddenCalendars: [{ accountId: 'acc_1', calendarId: 'cal_family' }],
      }),
    );
  });

  describe('two accounts that share a calendar id', () => {
    // Google serves `en.uk` and its replacement under different ids with identical events,
    // and gives Birthdays and Tasks the same id in every account, so a calendar id alone
    // never names one calendar.
    const HOLIDAYS = 'en-gb.uk#holiday@group.v.calendar.google.com';

    const setUp = (hidden: Array<{ accountId: string; calendarId: string }> = []) => {
      mockLoadSettings.mockReturnValue({
        isCalendarCollapsed: false,
        menuBarDisplayMode: 'nextEvent',
        showMenuBarAccountColor: true,
        hiddenCalendars: hidden,
      });
      manager.createTray();
      manager.updateAccounts([
        {
          id: 'acc_work' as AccountId,
          name: 'Work',
          color: '#3b82f6',
          partition: 'persist:magical_work',
          email: 'me@work.com',
          calendars: [
            { id: 'me@work.com', name: 'Me', color: '#039be5' },
            { id: HOLIDAYS, name: 'Holidays', color: '#0b8043' },
          ],
        },
        {
          id: 'acc_personal' as AccountId,
          name: 'Personal',
          color: '#22c55e',
          partition: 'persist:magical_personal',
          email: 'me@example.com',
          calendars: [
            { id: 'me@example.com', name: 'Me', color: '#039be5' },
            { id: HOLIDAYS, name: 'Holidays', color: '#0b8043' },
          ],
        },
      ]);
    };

    const lastTrayUpdate = () =>
      mockPushTray.mock.calls.at(-1)?.[0] as {
        hiddenCalendars: Array<{ accountId: string; calendarId: string }>;
        calendars: Array<{ accountId: string; id: string }>;
        events: Array<{ accountId: string; id: string; deepLink?: string }>;
      };

    it('lists the calendar under each account, so the popover can toggle one', () => {
      setUp();

      expect(lastTrayUpdate().calendars.filter((c) => c.id === HOLIDAYS)).toEqual([
        expect.objectContaining({ accountId: 'acc_work', id: HOLIDAYS }),
        expect.objectContaining({ accountId: 'acc_personal', id: HOLIDAYS }),
      ]);
    });

    it('carries the account into the hidden set, so hiding one leaves the other', () => {
      setUp([{ accountId: 'acc_personal', calendarId: HOLIDAYS }]);

      const hidden = lastTrayUpdate().hiddenCalendars;
      expect(hidden).toContainEqual({ accountId: 'acc_personal', calendarId: HOLIDAYS });
      expect(hidden).not.toContainEqual({ accountId: 'acc_work', calendarId: HOLIDAYS });

      const widgetInput = mockBuildWidgetCache.mock.calls.at(-1)?.[0] as {
        hiddenCalendars: Array<{ accountId: string; calendarId: string }>;
      };
      expect(widgetInput.hiddenCalendars).toContainEqual({
        accountId: 'acc_personal',
        calendarId: HOLIDAYS,
      });
    });

    it('keeps each copy’s own link, so the reveal opens the right account’s chip', () => {
      setUp();
      // The two UK holiday feeds carry the same event ids. Each copy is decoded under its
      // own account and keeps that account's `eid`, so the reveal opens a chip Google
      // actually draws. Merging the copies by event id would send it to whichever account
      // the merge happened to keep.
      const dst = (eid: string): NormalizedCalendarEvent =>
        ({
          id: 'dst_20261025',
          calendarIds: [HOLIDAYS],
          summary: 'Daylight Saving Time ends',
          startTime: new Date('2026-10-25T00:00:00Z'),
          endTime: new Date('2026-10-26T00:00:00Z'),
          isAllDay: true,
          myResponseStatus: 3,
          webUrl: `https://www.google.com/calendar/event?eid=${eid}`,
        }) as NormalizedCalendarEvent;

      manager.updateEvents(
        new Map([
          ['acc_work' as AccountId, [dst('WORK_EID')]],
          ['acc_personal' as AccountId, [dst('PERSONAL_EID')]],
        ]),
      );

      const events = lastTrayUpdate().events;
      expect(events.find((e) => e.accountId === 'acc_personal')?.deepLink).toContain(
        `account=acc_personal&eid=${encodeURIComponent('PERSONAL_EID')}`,
      );
      expect(events.find((e) => e.accountId === 'acc_work')?.deepLink).toContain(
        `account=acc_work&eid=${encodeURIComponent('WORK_EID')}`,
      );
    });
  });

  it('drops events for an account that is no longer configured', () => {
    // Removing and re-adding one Google account issues a new id, so the old one's events
    // outlive every calendar row and cannot be hidden: the filter menu lists calendars,
    // and a calendar with no account has none to list.
    mockLoadSettings.mockReturnValue({
      isCalendarCollapsed: false,
      menuBarDisplayMode: 'nextEvent',
      showMenuBarAccountColor: true,
      hiddenCalendars: [],
    });
    manager.createTray();
    manager.updateAccounts([
      {
        id: 'acc_work' as AccountId,
        name: 'Work',
        color: '#3b82f6',
        partition: 'persist:work',
        email: 'me@work.com',
      },
    ]);
    manager.updateEvents(
      new Map([
        [
          'acc_gone' as AccountId,
          [
            {
              id: 'dst',
              calendarIds: ['en.uk#holiday@group.v.calendar.google.com'],
              summary: 'Daylight Saving Time ends',
              startTime: new Date('2026-10-25T00:00:00Z'),
              endTime: new Date('2026-10-26T00:00:00Z'),
              isAllDay: true,
              myResponseStatus: 3,
            } as NormalizedCalendarEvent,
          ],
        ],
      ]),
    );

    expect(mockPushTray).toHaveBeenLastCalledWith(expect.objectContaining({ events: [] }));
  });

  it('handles tray.setCalendarCollapsed by persisting preference', () => {
    manager.handleEvent('tray.setCalendarCollapsed', { isCollapsed: true });
    expect(mockSaveSetting).toHaveBeenCalledWith('isCalendarCollapsed', true);
  });

  it('handles tray.rsvp by forwarding to calendarService', () => {
    for (const answer of ['yes', 'no', 'maybe'] as const) {
      manager.handleEvent('tray.rsvp', {
        accountId: 'acc_work',
        eventId: 'event_99',
        response: answer,
      });
      expect(mockCalendarService.answerRsvp).toHaveBeenLastCalledWith(
        'acc_work',
        'event_99',
        answer,
      );
    }
  });

  it('records the answer it forwards', () => {
    manager.handleEvent('tray.rsvp', {
      accountId: 'acc_work',
      eventId: 'event_99',
      response: 'maybe',
    });

    expect(mockLog.info).toHaveBeenCalledWith('Answering maybe to event_99 on acc_work');
  });

  it('says so when an RSVP arrives without the account or event it is for', () => {
    // Dropping these silently made a click the popover sent look exactly like a click that
    // never reached Main, which is the whole of the report "the menu bar RSVP does nothing".
    manager.handleEvent('tray.rsvp', { eventId: 'event_99', response: 'yes' });

    expect(mockCalendarService.answerRsvp).not.toHaveBeenCalled();
    expect(mockLog.warn).toHaveBeenCalledWith(
      expect.stringContaining('Dropping tray.rsvp: no account id'),
    );
    expect(mockLog.warn.mock.calls.flat().join(' ')).not.toContain('event_99');
  });

  it('says so when there is no calendar service to answer through', () => {
    const bare = new MenuBarManager(
      () => mockWindow as never,
      () => mockAccountsManager as never,
      () => null as never,
      mockSettings,
      mockWidgetCache,
      mockOnNewEvent,
      mockOnOpenSettings,
      mockOnOpenApp,
      mockOnSearch,
    );

    bare.handleEvent('tray.rsvp', {
      accountId: 'acc_work',
      eventId: 'event_99',
      response: 'yes',
    });

    expect(mockLog.warn).toHaveBeenCalledWith(expect.stringContaining('no calendar service'));
  });

  it('ignores an answer it does not recognise rather than guessing one', () => {
    // It used to default to yes, and a number meaning tentative elsewhere in the app meant
    // declined here. Answering the wrong thing on someone's behalf is worse than not
    // answering.
    manager.handleEvent('tray.rsvp', { accountId: 'acc_work', eventId: 'event_99', response: 2 });

    expect(mockCalendarService.answerRsvp).not.toHaveBeenCalled();
  });

  it('handles tray.deleteEvent by forwarding to calendarService', () => {
    manager.handleEvent('tray.deleteEvent', {
      accountId: 'acc_work',
      eventId: 'event_99',
    });
    expect(mockCalendarService.deleteEvent).toHaveBeenCalledWith('acc_work', 'event_99');
  });

  it('handles tray.setTaskCompleted by forwarding to calendarService', () => {
    manager.handleEvent('tray.setTaskCompleted', {
      accountId: 'acc_work',
      eventId: 'event_99',
      completed: true,
    });
    expect(mockCalendarService.setTaskCompleted).toHaveBeenCalledWith('acc_work', 'event_99', true);
  });

  it('forwards a reopen as completed false', () => {
    manager.handleEvent('tray.setTaskCompleted', {
      accountId: 'acc_work',
      eventId: 'event_99',
      completed: false,
    });
    expect(mockCalendarService.setTaskCompleted).toHaveBeenCalledWith(
      'acc_work',
      'event_99',
      false,
    );
  });

  it('treats a missing completed flag as a completion', () => {
    manager.handleEvent('tray.setTaskCompleted', {
      accountId: 'acc_work',
      eventId: 'event_99',
    });
    expect(mockCalendarService.setTaskCompleted).toHaveBeenCalledWith('acc_work', 'event_99', true);
  });

  it('handles tray.focusEvent by delegating to calendarService.openDeepLink', () => {
    const testEvent: NormalizedCalendarEvent = {
      id: 'event_focus',
      calendarIds: ['cal_work'],
      summary: 'Focus Me',
      webUrl: 'https://calendar.google.com/calendar/event?eid=ABC_FOCUS_123',
      startTime: new Date('2026-09-17T12:00:00Z'),
      endTime: new Date('2026-09-17T13:00:00Z'),
      isAllDay: false,
      myResponseStatus: 1,
      created: null,
      updated: null,
      attendees: [],
      eventType: 0,
      reminders: 'unknown',
    };
    manager.updateEvents(new Map([['acc_work' as AccountId, [testEvent]]]));
    mockCalendarService.findEvent.mockReturnValue(testEvent);

    manager.handleEvent('tray.focusEvent', {
      accountId: 'acc_work',
      eventId: 'event_focus',
    });

    expect(mockCalendarService.openDeepLink).toHaveBeenCalledWith(
      expect.stringContaining('magical://event?account=acc_work&eid=ABC_FOCUS_123'),
    );
    expect(mockWindow.show).toHaveBeenCalled();
    expect(mockWindow.focus).toHaveBeenCalled();
  });

  it('falls back to a day link when the event carries no resolvable eid', () => {
    const noEidEvent = {
      id: 'event_no_eid',
      calendarIds: ['cal_work'],
      summary: 'No Link',
      startTime: new Date('2026-09-17T12:00:00Z'),
      endTime: new Date('2026-09-17T13:00:00Z'),
      isAllDay: false,
      myResponseStatus: 1,
    } as NormalizedCalendarEvent;
    manager.updateEvents(new Map([['acc_work' as AccountId, [noEidEvent]]]));
    mockCalendarService.findEvent.mockReturnValue(noEidEvent);

    manager.handleEvent('tray.focusEvent', { accountId: 'acc_work', eventId: 'event_no_eid' });

    expect(mockCalendarService.openDeepLink).toHaveBeenCalledWith(
      'magical://date?account=acc_work&at=2026-09-17T12%3A00%3A00.000Z',
    );
  });

  it('shows the account rather than nothing when the event is not cached', () => {
    manager.handleEvent('tray.focusEvent', { accountId: 'acc_work', eventId: 'missing' });

    expect(mockCalendarService.openDeepLink).not.toHaveBeenCalled();
    expect(mockAccountsManager.switchAccount).toHaveBeenCalledWith('acc_work');
    expect(mockWindow.show).toHaveBeenCalled();
  });

  it('opens the window on the account when focusEvent arrives with no window', () => {
    const mockOnOpenAppClosed = vi.fn();
    const closedManager = new MenuBarManager(
      () => null,
      () => null,
      () => null,
      mockSettings,
      mockWidgetCache,
      mockOnNewEvent,
      mockOnOpenSettings,
      mockOnOpenAppClosed,
    );

    closedManager.handleEvent('tray.focusEvent', { accountId: 'acc_work', eventId: 'missing' });

    expect(mockOnOpenAppClosed).toHaveBeenCalledWith('acc_work');
  });

  it('builds a window for a pop-out when none is open', () => {
    const mockOnPopOut = vi.fn();
    const closedManager = new MenuBarManager(
      () => null,
      () => null,
      () => mockCalendarService as never,
      mockSettings,
      mockWidgetCache,
      mockOnNewEvent,
      mockOnOpenSettings,
      mockOnOpenApp,
      undefined,
      mockOnPopOut,
    );
    const event: NormalizedCalendarEvent = {
      id: 'event_pop',
      calendarIds: ['cal_work'],
      summary: 'Pop Out Me',
      webUrl: 'https://calendar.google.com/calendar/event?eid=ABC_POP_123',
      startTime: new Date('2026-09-17T12:00:00Z'),
      endTime: new Date('2026-09-17T13:00:00Z'),
      isAllDay: false,
      myResponseStatus: 1,
      created: null,
      updated: null,
      attendees: [],
      eventType: 0,
      reminders: 'unknown',
    };
    mockCalendarService.findEvent.mockReturnValue(event);

    closedManager.handleEvent('tray.popOutEvent', { accountId: 'acc_work', eventId: 'event_pop' });

    expect(mockOnPopOut).toHaveBeenCalledWith('acc_work', 'ABC_POP_123');
  });
  describe('an event held by several calendars', () => {
    const RECRUITING = 'recruiting@group.calendar.google.com';

    const setUp = (calendarIds: string[]) => {
      mockLoadSettings.mockReturnValue({
        isCalendarCollapsed: false,
        menuBarDisplayMode: 'nextEvent',
        showMenuBarAccountColor: true,
        hiddenCalendars: [{ accountId: 'acc_work', calendarId: RECRUITING }],
      });
      manager.createTray();
      manager.updateAccounts([
        {
          id: 'acc_work' as AccountId,
          name: 'Work',
          color: '#3b82f6',
          partition: 'persist:magical_work',
          email: 'me@work.com',
          calendars: [
            { id: 'me@work.com', name: 'Alex', color: '#039be5' },
            { id: RECRUITING, name: 'Recruiting', color: '#f4511e' },
          ],
        },
      ]);
      manager.updateEvents(
        new Map([
          [
            'acc_work' as AccountId,
            [
              {
                id: 'team_sync',
                calendarIds,
                summary: 'Team Sync',
                startTime: new Date('2026-09-16T13:30:00Z'),
                endTime: new Date('2026-09-16T14:30:00Z'),
                isAllDay: false,
                myResponseStatus: 3,
              } as NormalizedCalendarEvent,
            ],
          ],
        ]),
      );
    };

    /** What the widget snapshot was built from. */
    const widgetInput = () =>
      mockBuildWidgetCache.mock.calls.at(-1)?.[0] as {
        events: Array<{ id: string; calendarIds: string[] }>;
        hiddenCalendars: Array<{ accountId: string; calendarId: string }>;
      };

    it('hands the widgets every event, hidden calendars and all', () => {
      // Each widget carries its own choice of calendars, which only the extension can
      // read, so a snapshot filtered here would decide for it.
      setUp([RECRUITING]);
      expect(widgetInput().events.map((e) => e.id)).toEqual(['team_sync']);
    });

    it('hands the widgets the popover filter, for a widget that has never been configured', () => {
      setUp([RECRUITING]);
      expect(widgetInput().hiddenCalendars).toEqual([
        { accountId: 'acc_work', calendarId: RECRUITING },
      ]);
    });

    it('draws it as a calendar the user can still see', () => {
      // Painting it in the hidden calendar's colour names a calendar they have just taken
      // out of their day.
      setUp([RECRUITING, 'me@work.com']);
      expect(mockPushTray).toHaveBeenLastCalledWith(
        expect.objectContaining({
          events: [
            expect.objectContaining({
              id: 'team_sync',
              colorHex: '#039be5',
              calendarName: 'Alex',
              calendarIds: [RECRUITING, 'me@work.com'],
            }),
          ],
        }),
      );
    });

    it('leaves the popover to do its own filtering, and sends every calendar', () => {
      // The popover holds the user's live filter, which a toggle has not yet persisted
      // back here, so it needs the whole list rather than a verdict.
      setUp([RECRUITING]);
      expect(mockPushTray).toHaveBeenLastCalledWith(
        expect.objectContaining({
          events: [expect.objectContaining({ id: 'team_sync', calendarIds: [RECRUITING] })],
        }),
      );
    });
  });

  describe('health', () => {
    const account = (id: string): CalendarAccount => ({
      id: id as AccountId,
      name: id,
      color: '#039be5',
      partition: `persist:magical_${id}`,
      email: `${id}@example.com`,
    });

    const lastUpdate = () =>
      mockPushTray.mock.calls.at(-1)?.[0] as {
        isOffline: boolean;
        isRestricted: boolean;
        lastSyncedAt?: number;
        accounts: { id: string; needsAuth: boolean }[];
      };

    beforeEach(() => {
      manager.createTray();
      manager.updateAccounts([account('acc_work'), account('acc_home')]);
    });

    it('calls the popover offline only when no account can reach the network', () => {
      manager.setAccountHealth('acc_work' as AccountId, 'offline');
      expect(lastUpdate().isOffline).toBe(false);

      manager.setAccountHealth('acc_home' as AccountId, 'offline');
      expect(lastUpdate().isOffline).toBe(true);

      // One account reading again is enough: its agenda is live, so a band across the
      // whole popover saying the network is gone would be false for what is on screen.
      manager.setAccountHealth('acc_work' as AccountId, 'ok');
      expect(lastUpdate().isOffline).toBe(false);
    });

    it('surfaces a tenant policy refusal as restricted, not offline or sign-in', () => {
      manager.setAccountHealth('acc_work' as AccountId, 'restricted');
      manager.setAccountHealth('acc_home' as AccountId, 'ok');

      expect(lastUpdate().isRestricted).toBe(true);
      expect(lastUpdate().isOffline).toBe(false);
      // A policy block is not something the user can sign their way out of.
      expect(lastUpdate().accounts.map((a) => a.needsAuth)).toEqual([false, false]);
    });

    it('does not call a moved wire format offline', () => {
      manager.setAccountHealth('acc_work' as AccountId, 'unreadable');
      manager.setAccountHealth('acc_home' as AccountId, 'unreadable');

      // Google answered, so the network is fine and the app is what is broken. Telling
      // the user to check their connection sends them after the wrong problem.
      expect(lastUpdate().isOffline).toBe(false);
    });

    it('treats a signed-out account as needing auth rather than as offline', () => {
      manager.setAccountHealth('acc_work' as AccountId, 'signed-out');
      manager.setAccountHealth('acc_home' as AccountId, 'signed-out');

      expect(lastUpdate().isOffline).toBe(false);
      expect(lastUpdate().accounts.map((a) => a.needsAuth)).toEqual([true, true]);
    });

    it('marks only the account whose session expired', () => {
      manager.setAccountHealth('acc_work' as AccountId, 'signed-out');
      manager.setAccountHealth('acc_home' as AccountId, 'ok');

      expect(lastUpdate().accounts).toEqual([
        expect.objectContaining({ id: 'acc_work', needsAuth: true }),
        expect.objectContaining({ id: 'acc_home', needsAuth: false }),
      ]);
    });

    it('is not offline before any account has reported', () => {
      expect(lastUpdate().isOffline).toBe(false);
    });

    it('reports the oldest read among the accounts that have stopped reading', () => {
      const older = new Date('2026-03-01T09:00:00Z');
      const newer = new Date('2026-03-01T09:30:00Z');

      manager.setAccountHealth('acc_work' as AccountId, 'stale', older);
      manager.setAccountHealth('acc_home' as AccountId, 'stale', newer);

      // The worst case, not an average nothing actually experienced.
      expect(lastUpdate().lastSyncedAt).toBe(older.getTime());
    });

    it('leaves an account that is reading normally out of the age', () => {
      const stalled = new Date('2026-03-01T09:00:00Z');

      manager.setAccountHealth('acc_home' as AccountId, 'ok', new Date('2026-03-01T11:00:00Z'));
      manager.setAccountHealth('acc_work' as AccountId, 'stale', stalled);

      expect(lastUpdate().lastSyncedAt).toBe(stalled.getTime());
    });

    it('withdraws the age once everything is reading again', () => {
      manager.setAccountHealth('acc_work' as AccountId, 'stale', new Date('2026-03-01T09:00:00Z'));
      expect(lastUpdate().lastSyncedAt).toBeDefined();

      manager.setAccountHealth('acc_work' as AccountId, 'ok', new Date('2026-03-01T11:00:00Z'));
      manager.setAccountHealth('acc_home' as AccountId, 'ok', new Date('2026-03-01T11:00:00Z'));

      // Absent rather than stale: "last synced two hours ago" left over a live agenda is
      // the same class of lie the banner exists to prevent.
      expect(lastUpdate().lastSyncedAt).toBeUndefined();
    });

    it('forgets a removed account rather than staying offline for it', () => {
      manager.setAccountHealth('acc_work' as AccountId, 'offline');
      manager.setAccountHealth('acc_home' as AccountId, 'offline');
      expect(lastUpdate().isOffline).toBe(true);

      // Removed, then added back: the account has read nothing since, so its old failure
      // must not be one of the two that hold the popover offline.
      manager.updateAccounts([account('acc_work')]);
      manager.updateAccounts([account('acc_work'), account('acc_home')]);

      expect(lastUpdate().isOffline).toBe(false);
    });

    it('pushes nothing when an account reports the same health twice', () => {
      manager.setAccountHealth('acc_work' as AccountId, 'ok');
      const before = mockPushTray.mock.calls.length;
      manager.setAccountHealth('acc_work' as AccountId, 'ok');

      expect(mockPushTray.mock.calls.length).toBe(before);
    });
  });

  describe('widget cache', () => {
    it('reloads the widgets only when the snapshot was written', () => {
      manager.createTray();

      expect(mockWriteWidgetCache).toHaveBeenCalledWith(
        expect.objectContaining({ updatedAt: 0 }),
        mockAppGroupContainerPath,
      );
      expect(mockReloadNativeWidgets).not.toHaveBeenCalled();

      mockWriteWidgetCache.mockReturnValueOnce(true);
      manager.pushUpdate();

      expect(mockReloadNativeWidgets).toHaveBeenCalledTimes(1);
    });
  });

  describe('task completion handling', () => {
    const taskEvent: NormalizedCalendarEvent = {
      id: 'task_1',
      calendarIds: ['tasks@tasks.google.com'],
      summary: 'Review design doc',
      startTime: new Date('2026-09-17T10:00:00Z'),
      endTime: new Date('2026-09-17T11:00:00Z'),
      isAllDay: false,
      eventType: 7, // TASK
      isCompleted: true,
      myResponseStatus: 'notInvited',
      webUrl: '',
      created: null,
      updated: null,
      attendees: [],
      reminders: 'unknown',
    };

    it('serializes isCompleted and passes showCompletedTasks to the popover', () => {
      mockLoadSettings.mockReturnValue({
        isCalendarCollapsed: false,
        menuBarDisplayMode: 'nextEvent',
        showMenuBarAccountColor: true,
        hiddenCalendars: [],
        showCompletedTasks: true,
      });

      manager.createTray();
      manager.updateAccounts([
        {
          id: 'acc_work' as AccountId,
          name: 'Work',
          color: '#039be5',
          partition: 'persist:work',
          email: 'work@example.com',
        },
      ]);
      manager.updateEvents(new Map([['acc_work' as AccountId, [taskEvent]]]));

      expect(mockPushTray).toHaveBeenLastCalledWith(
        expect.objectContaining({
          showCompletedTasks: true,
          events: [
            expect.objectContaining({
              id: 'task_1',
              isCompleted: true,
            }),
          ],
        }),
      );
    });

    it('filters out completed tasks from widgets when showCompletedTasks is false', () => {
      mockLoadSettings.mockReturnValue({
        isCalendarCollapsed: false,
        menuBarDisplayMode: 'nextEvent',
        showMenuBarAccountColor: true,
        hiddenCalendars: [],
        showCompletedTasks: false,
      });

      manager.createTray();
      manager.updateAccounts([
        {
          id: 'acc_work' as AccountId,
          name: 'Work',
          color: '#039be5',
          partition: 'persist:work',
          email: 'work@example.com',
        },
      ]);
      manager.updateEvents(new Map([['acc_work' as AccountId, [taskEvent]]]));

      expect(mockBuildWidgetCache).toHaveBeenLastCalledWith(
        expect.objectContaining({
          events: [],
          activeAccountId: 'acc_work',
        }),
      );
    });

    it('retains completed tasks in widgets when showCompletedTasks is true', () => {
      mockLoadSettings.mockReturnValue({
        isCalendarCollapsed: false,
        menuBarDisplayMode: 'nextEvent',
        showMenuBarAccountColor: true,
        hiddenCalendars: [],
        showCompletedTasks: true,
      });

      manager.createTray();
      manager.updateAccounts([
        {
          id: 'acc_work' as AccountId,
          name: 'Work',
          color: '#039be5',
          partition: 'persist:work',
          email: 'work@example.com',
        },
      ]);
      manager.updateEvents(new Map([['acc_work' as AccountId, [taskEvent]]]));

      expect(mockBuildWidgetCache).toHaveBeenLastCalledWith(
        expect.objectContaining({
          events: [expect.objectContaining({ id: 'task_1', isCompleted: true })],
          activeAccountId: 'acc_work',
        }),
      );
    });

    it('persists setting and pushes update on tray.setShowCompletedTasks event', () => {
      manager.createTray();
      const handled = manager.handleEvent('tray.setShowCompletedTasks', {
        showCompletedTasks: true,
      });

      expect(handled).toBe(true);
      expect(mockSaveSetting).toHaveBeenCalledWith('showCompletedTasks', true);
      expect(mockPushTray).toHaveBeenCalledWith(expect.any(Object));
    });
  });

  describe('declined event handling', () => {
    const declinedEvent: NormalizedCalendarEvent = {
      id: 'declined_1',
      calendarIds: ['team@example.com'],
      summary: 'Declined review',
      startTime: new Date('2026-09-17T10:00:00Z'),
      endTime: new Date('2026-09-17T11:00:00Z'),
      isAllDay: false,
      eventType: 0,
      myResponseStatus: 1,
      webUrl: '',
      created: null,
      updated: null,
      attendees: [],
      reminders: 'unknown',
    };

    function loadDeclinedEvent(showDeclinedEvents: boolean): void {
      mockLoadSettings.mockReturnValue({
        isCalendarCollapsed: false,
        menuBarDisplayMode: 'nextEvent',
        showMenuBarAccountColor: true,
        hiddenCalendars: [],
        showCompletedTasks: true,
        showDeclinedEvents,
      });

      manager.createTray();
      manager.updateAccounts([
        {
          id: 'acc_work' as AccountId,
          name: 'Work',
          color: '#039be5',
          partition: 'persist:work',
          email: 'work@example.com',
        },
      ]);
      manager.updateEvents(new Map([['acc_work' as AccountId, [declinedEvent]]]));
    }

    it('filters out declined events from widgets when showDeclinedEvents is false', () => {
      loadDeclinedEvent(false);

      expect(mockBuildWidgetCache).toHaveBeenLastCalledWith(
        expect.objectContaining({ events: [], activeAccountId: 'acc_work' }),
      );
    });

    it('retains declined events in widgets when showDeclinedEvents is true', () => {
      loadDeclinedEvent(true);

      expect(mockBuildWidgetCache).toHaveBeenLastCalledWith(
        expect.objectContaining({
          events: [expect.objectContaining({ id: 'declined_1', myResponseStatus: 1 })],
          activeAccountId: 'acc_work',
        }),
      );
    });

    it('persists setting and pushes update on tray.setShowDeclinedEvents event', () => {
      manager.createTray();
      const handled = manager.handleEvent('tray.setShowDeclinedEvents', {
        showDeclinedEvents: false,
      });

      expect(handled).toBe(true);
      expect(mockSaveSetting).toHaveBeenCalledWith('showDeclinedEvents', false);
      expect(mockPushTray).toHaveBeenCalledWith(expect.any(Object));
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('tray date window and push deduplication', () => {
    it('omits events falling outside the default -30d..+60d window', () => {
      manager.createTray();
      manager.updateAccounts([
        {
          id: 'acc_work' as AccountId,
          name: 'Work',
          color: '#039be5',
          partition: 'persist:work',
          email: 'work@example.com',
        },
      ]);

      const nearEvent: NormalizedCalendarEvent = {
        id: 'near',
        calendarIds: ['work@example.com'],
        summary: 'Tomorrow Meeting',
        created: null,
        updated: null,
        startTime: new Date('2026-09-17T10:00:00Z'),
        endTime: new Date('2026-09-17T11:00:00Z'),
        isAllDay: false,
        eventType: 0,
        attendees: [],
        myResponseStatus: 1,
        reminders: [],
        webUrl: '',
      };

      const distantPastEvent: NormalizedCalendarEvent = {
        id: 'distant_past',
        calendarIds: ['work@example.com'],
        summary: 'Old Meeting',
        created: null,
        updated: null,
        startTime: new Date('2026-07-01T10:00:00Z'),
        endTime: new Date('2026-07-01T11:00:00Z'),
        isAllDay: false,
        eventType: 0,
        attendees: [],
        myResponseStatus: 1,
        reminders: [],
        webUrl: '',
      };

      const distantFutureEvent: NormalizedCalendarEvent = {
        id: 'distant_future',
        calendarIds: ['work@example.com'],
        summary: 'Next Year Meeting',
        created: null,
        updated: null,
        startTime: new Date('2027-01-01T10:00:00Z'),
        endTime: new Date('2027-01-01T11:00:00Z'),
        isAllDay: false,
        eventType: 0,
        attendees: [],
        myResponseStatus: 1,
        reminders: [],
        webUrl: '',
      };

      manager.updateEvents(
        new Map([['acc_work' as AccountId, [nearEvent, distantPastEvent, distantFutureEvent]]]),
      );

      const last = mockPushTray.mock.calls.at(-1)?.[0] as SerializedTrayPayload;
      const ids = last.events.map((e) => e.id);
      expect(ids).toContain('near');
      expect(ids).not.toContain('distant_past');
      expect(ids).not.toContain('distant_future');
    });

    it('widens the date window and pushes when tray.ensureRange is received', () => {
      manager.createTray();
      manager.updateAccounts([
        {
          id: 'acc_work' as AccountId,
          name: 'Work',
          color: '#039be5',
          partition: 'persist:work',
          email: 'work@example.com',
        },
      ]);

      const distantEvent: NormalizedCalendarEvent = {
        id: 'distant_future',
        calendarIds: ['work@example.com'],
        summary: 'Future Meeting',
        created: null,
        updated: null,
        startTime: new Date('2027-01-01T10:00:00Z'),
        endTime: new Date('2027-01-01T11:00:00Z'),
        isAllDay: false,
        eventType: 0,
        attendees: [],
        myResponseStatus: 1,
        reminders: [],
        webUrl: '',
      };

      manager.updateEvents(new Map([['acc_work' as AccountId, [distantEvent]]]));
      let last = mockPushTray.mock.calls.at(-1)?.[0] as SerializedTrayPayload;
      expect(last.events).toHaveLength(0);

      // ensureRange for target date in 2027
      manager.handleEvent('tray.ensureRange', {
        targetDateMs: new Date('2027-01-01T10:00:00Z').getTime(),
      });

      last = mockPushTray.mock.calls.at(-1)?.[0] as SerializedTrayPayload;
      expect(last.events.map((e) => e.id)).toContain('distant_future');
    });

    it('does not dispatch a second tray.update when the payload is identical', () => {
      manager.createTray();
      const callsBefore = mockPushTray.mock.calls.length;

      // Pushing again without changes should be dropped
      manager.pushUpdate();
      const callsAfter = mockPushTray.mock.calls.length;
      expect(callsAfter).toBe(callsBefore);
    });
  });
});
