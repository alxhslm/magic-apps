import type { AccountId } from '@magic-apps/core';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { BaseWindow } from 'electron';
import { SidebarManager } from '../../../src/main/surfaces/sidebar-manager.js';
import type { AccountsManager } from '../../../src/main/windows/accounts-manager.js';
import type { CalendarService } from '../../../src/main/owners/calendar/calendar-service.js';
import type { CalendarAccount } from '../../../src/main/owners/accounts/accounts.js';
import type { NormalizedCalendarEvent } from '../../../src/main/calendar-decoder.js';
import type { SerializedTrayPayload } from '../../../src/main/tray-payload.js';
import * as nativeAddon from '../../../src/main/native/native-addon.js';

vi.mock('../../../src/main/native/native-addon.js', async () => {
  const { makeAddonStub } = await import('../../native-stubs.js');
  return makeAddonStub();
});
const mockSaveSetting = vi.fn();
const defaultSettings = {
  sidebarVisible: true,
  isCalendarCollapsed: false,
  lastActiveAccountId: 'acc_personal',
  firstWeekdayByAccount: {} as Record<string, number>,
  showCompletedTasks: true,
  showDeclinedEvents: true,
};
const mockLoadSettings = vi.fn().mockReturnValue(defaultSettings);
const mockOpenExternal = vi.fn();

vi.mock('electron', async () => {
  const { makeElectronStub } = await import('../../native-stubs.js');
  const electron = makeElectronStub();
  vi.mocked(electron.shell.openExternal).mockImplementation((url: string) => mockOpenExternal(url));
  return electron;
});

// The manager takes its settings store as a constructor argument, so the fake is injected
// per manager rather than stubbing the module.
const settingsStore = {
  loadSettings: mockLoadSettings,
  saveSetting: mockSaveSetting,
};
/** The configured-account reader, injected so the sidebar never touches the accounts file. */
const noAccountsFallback = (): CalendarAccount[] => [];

describe('SidebarManager', () => {
  let sidebarAttach: ReturnType<typeof vi.fn>;
  let sidebarSetVisible: ReturnType<typeof vi.fn>;
  let sidebarSetViewMode: ReturnType<typeof vi.fn>;
  let sidebarUpdateData: ReturnType<typeof vi.fn>;
  let sidebarSetTransparency: ReturnType<typeof vi.fn>;
  let sidebarSetScrollPosition: ReturnType<typeof vi.fn>;
  let mockMainWindow: BaseWindow;
  let mockAccountsManager: AccountsManager;

  beforeEach(() => {
    vi.clearAllMocks();
    // Individual tests override this, so it goes back to the default every time rather
    // than leaving the last test's accounts behind.
    mockLoadSettings.mockReturnValue({ ...defaultSettings, firstWeekdayByAccount: {} });
    sidebarAttach = vi.fn();
    sidebarSetVisible = vi.fn();
    sidebarSetViewMode = vi.fn();
    sidebarUpdateData = vi.fn();
    sidebarSetTransparency = vi.fn();
    sidebarSetScrollPosition = vi.fn();

    vi.mocked(nativeAddon.loadAddon).mockReturnValue({
      sidebarAttach,
      sidebarSetVisible,
      sidebarSetViewMode,
      sidebarUpdateData,
      sidebarSetTransparency,
      sidebarSetScrollPosition,
    } as unknown as nativeAddon.NativeAddon);

    mockMainWindow = {
      getNativeWindowHandle: vi.fn().mockReturnValue(Buffer.from('handle')),
      isDestroyed: vi.fn().mockReturnValue(false),
      getSize: vi.fn().mockReturnValue([1280, 820]),
      setSize: vi.fn(),
      setMinimumSize: vi.fn(),
    } as unknown as BaseWindow;

    mockAccountsManager = {
      updateLayout: vi.fn(),
      navigateToDate: vi.fn().mockResolvedValue(true),
      revealEvent: vi.fn().mockResolvedValue('revealed'),
      editEventInWindow: vi.fn(),
      switchAccount: vi.fn(),
      getActiveAccountId: vi.fn().mockReturnValue('acc_personal'),
      getAccounts: vi.fn().mockReturnValue([]),
    } as unknown as AccountsManager;
  });

  it('attaches to native window and pushes initial mode', () => {
    const manager = new SidebarManager(
      () => mockMainWindow,
      () => mockAccountsManager,
      settingsStore,
      noAccountsFallback,
    );

    manager.attach(mockMainWindow);

    expect(sidebarAttach).toHaveBeenCalledWith(Buffer.from('handle'));
    expect(sidebarSetVisible).toHaveBeenCalledWith(true, false);
    expect(sidebarSetViewMode).toHaveBeenCalledWith('day', undefined, undefined);
    expect(mockMainWindow.setMinimumSize).toHaveBeenCalledWith(1320, 600);
  });

  it('falls back to the configured account reader when the manager holds none', () => {
    const emptyManager = {
      ...mockAccountsManager,
      getAccounts: () => [],
    } as unknown as AccountsManager;
    const fallback: CalendarAccount[] = [
      { id: 'fb' as AccountId, name: 'Fallback', partition: 'persist:fb', color: '#000000' },
    ];
    const manager = new SidebarManager(
      () => mockMainWindow,
      () => emptyManager,
      settingsStore,
      () => fallback,
    );

    expect(manager.getAccounts()).toEqual(fallback);
  });

  it('toggles sidebar visibility, saves setting, and triggers layout update', () => {
    vi.useFakeTimers();
    const manager = new SidebarManager(
      () => mockMainWindow,
      () => mockAccountsManager,
      settingsStore,
      noAccountsFallback,
    );

    manager.toggleSidebar();

    expect(mockSaveSetting).toHaveBeenCalledWith('sidebarVisible', false);
    expect(sidebarSetVisible).toHaveBeenCalledWith(false, true);
    vi.advanceTimersByTime(300);
    expect(mockAccountsManager.updateLayout).toHaveBeenCalled();

    manager.toggleSidebar();
    expect(mockSaveSetting).toHaveBeenCalledWith('sidebarVisible', true);
    expect(sidebarSetVisible).toHaveBeenCalledWith(true, true);
    vi.useRealTimers();
  });

  it('triggers animateContentResize for in-place transitions when available', () => {
    const animateContentResize = vi.fn();
    const accountsWithAnimate = {
      ...mockAccountsManager,
      animateContentResize,
    };
    const manager = new SidebarManager(
      () => mockMainWindow,
      () => accountsWithAnimate as unknown as AccountsManager,
      settingsStore,
      noAccountsFallback,
    );

    // Initial state is visible: true. Toggling hides it.
    manager.toggleSidebar();
    expect(animateContentResize).toHaveBeenCalledWith(false, 250);

    // Explicit setVisible to true triggers expand animation
    manager.setVisible(true);
    expect(animateContentResize).toHaveBeenCalledWith(true, 250);
  });

  it('delegates to beginWindowAnimation when native addon returns targetWindowWidth', () => {
    const beginWindowAnimation = vi.fn();
    const accountsWithWindowAnim = {
      ...mockAccountsManager,
      beginWindowAnimation,
    };
    sidebarSetVisible.mockReturnValue(1320);

    const manager = new SidebarManager(
      () => mockMainWindow,
      () => accountsWithWindowAnim as unknown as AccountsManager,
      settingsStore,
      noAccountsFallback,
    );

    manager.toggleSidebar();
    expect(beginWindowAnimation).toHaveBeenCalledWith(1320, false);
  });

  it('updates window minimum size without conflicting manual setSize', () => {
    vi.mocked(mockMainWindow.getSize).mockReturnValue([1600, 820]);
    const manager = new SidebarManager(
      () => mockMainWindow,
      () => mockAccountsManager,
      settingsStore,
      noAccountsFallback,
    );

    // Initial min size with sidebar visible (980 + 340 = 1320)
    manager.updateWindowMinSize();
    expect(mockMainWindow.setMinimumSize).toHaveBeenCalledWith(1320, 600);
    expect(mockMainWindow.setSize).not.toHaveBeenCalled();

    // When addon is not handling sidebarSetVisible, fallback updates min width to 980
    vi.mocked(nativeAddon.loadAddon).mockReturnValue({} as nativeAddon.NativeAddon);
    manager.toggleSidebar();
    expect(mockMainWindow.setMinimumSize).toHaveBeenCalledWith(980, 600);
    expect(mockMainWindow.setSize).not.toHaveBeenCalled();
  });

  it('relays timeframe and anchor date changes to native addon', () => {
    const manager = new SidebarManager(
      () => mockMainWindow,
      () => mockAccountsManager,
      settingsStore,
      noAccountsFallback,
    );

    manager.setTimeframe('week', '2026-10-14');
    expect(sidebarSetViewMode).toHaveBeenCalledWith('week', '2026-10-14', undefined);

    manager.setTimeframe('day', '2026-10-15');
    expect(sidebarSetViewMode).toHaveBeenCalledWith('day', '2026-10-15', undefined);
  });

  it('covers the month the sidebar moved to, so its agenda is not empty', () => {
    const ensureRange = vi.fn<(start: Date, end: Date) => Promise<void>>(async () => {});
    const julyEvent = {
      id: 'july',
      summary: 'July standup',
      startTime: new Date('2027-07-06T09:00:00Z'),
      endTime: new Date('2027-07-06T09:30:00Z'),
      isAllDay: false,
      calendarIds: ['person@example.com'],
      attendees: [],
      eventType: 0,
      webUrl: null,
      created: null,
      updated: null,
      myResponseStatus: 0,
      reminders: 'unknown',
    };
    const manager = new SidebarManager(
      () => mockMainWindow,
      () => mockAccountsManager,
      settingsStore,
      noAccountsFallback,
      () =>
        ({
          ensureRange,
          getEvents: () => new Map([['acc_personal' as AccountId, [julyEvent]]]),
        }) as unknown as CalendarService,
    );
    manager.attach(mockMainWindow);
    manager.updateAccounts([
      {
        id: 'acc_personal' as AccountId,
        name: 'Personal',
        email: 'person@example.com',
        color: '#4285f4',
        calendarIds: ['person@example.com'],
        partition: 'persist:test',
      },
    ] as never);

    // Stepping to July in Month view. The event is already cached, because the poll reads a year
    // ahead; the window this manager serialised from ended 90 days from now, so the agenda drew
    // nothing until it widened to the month on screen.
    manager.setTimeframe('month', '2027-07-01');

    expect(ensureRange).toHaveBeenCalledTimes(1);
    const [start, end] = ensureRange.mock.calls[0] as [Date, Date];
    // The whole month is covered, and a week either side of it: a month grid draws whole weeks,
    // so its first and last rows hold days of the neighbouring months and the agenda shows them.
    expect(start.getTime()).toBeLessThanOrEqual(new Date(2027, 6, 1).getTime());
    expect(end.getTime()).toBeGreaterThanOrEqual(new Date(2027, 6, 31, 23, 59, 59, 999).getTime());
    expect(start.getTime()).toBeLessThan(new Date(2027, 6, 1).getTime());
    expect(end.getTime()).toBeGreaterThan(new Date(2027, 6, 31, 23, 59, 59, 999).getTime());

    const payload = JSON.parse(sidebarUpdateData.mock.calls.at(-1)![0]) as {
      events: { summary: string }[];
    };
    expect(payload.events.map((e) => e.summary)).toContain('July standup');
  });

  it('does not carry a month left behind into the next window', () => {
    // The window is the month on screen. It used to widen and never narrow, so stepping to 2028
    // and back to today kept serialising 2028 for the rest of the session.
    const farAhead = {
      id: 'far',
      summary: 'Far ahead standup',
      startTime: new Date('2028-07-06T09:00:00Z'),
      endTime: new Date('2028-07-06T09:30:00Z'),
      isAllDay: false,
      calendarIds: ['person@example.com'],
      attendees: [],
      eventType: 0,
      webUrl: null,
      created: null,
      updated: null,
      myResponseStatus: 0,
      reminders: 'unknown',
    };
    const manager = new SidebarManager(
      () => mockMainWindow,
      () => mockAccountsManager,
      settingsStore,
      noAccountsFallback,
      () =>
        ({
          ensureRange: vi.fn().mockResolvedValue(undefined),
          getEvents: () => new Map([['acc_personal' as AccountId, [farAhead]]]),
        }) as unknown as CalendarService,
    );
    manager.attach(mockMainWindow);
    manager.updateAccounts([
      {
        id: 'acc_personal' as AccountId,
        name: 'Personal',
        email: 'person@example.com',
        color: '#4285f4',
        calendarIds: ['person@example.com'],
        partition: 'persist:test',
      },
    ] as never);

    manager.setTimeframe('month', '2028-07-01');
    manager.setTimeframe('month', '2026-12-01');

    const payload = JSON.parse(sidebarUpdateData.mock.calls.at(-1)![0]) as {
      events: { summary: string }[];
    };
    expect(payload.events.map((e) => e.summary)).not.toContain('Far ahead standup');
  });

  it('bounds the agenda scroll to the days Google loaded', () => {
    // Schedule's feed is one list of days Google built, so it cannot scroll past either end.
    // An agenda scroll beyond them must not widen the window to days the feed cannot reach.
    const ensureRange = vi.fn().mockResolvedValue(undefined);
    const manager = new SidebarManager(
      () => mockMainWindow,
      () => mockAccountsManager,
      settingsStore,
      noAccountsFallback,
      () => ({ ensureRange, getEvents: () => new Map() }) as unknown as CalendarService,
    );
    manager.updateAccounts([
      {
        id: 'acc_personal' as AccountId,
        name: 'Personal',
        email: 'person@example.com',
        color: '#4285f4',
        calendarIds: ['person@example.com'],
        partition: 'persist:test',
      },
    ]);
    manager.setRange('2026-12-14', '2027-02-14');

    // Scrolling near the end asks for 60 days past the last loaded day.
    manager.handleSidebarAction(
      'sidebarEnsureRange',
      String(new Date('2027-02-14T00:00:00').getTime()),
    );

    const [start, end] = ensureRange.mock.calls.at(-1) as [Date, Date];
    expect(end.getTime()).toBeLessThanOrEqual(new Date('2027-02-14T23:59:59.999').getTime());
    expect(start.getTime()).toBeGreaterThanOrEqual(new Date('2026-12-14T00:00:00').getTime());
  });

  it('lets the agenda scroll freely in a view with no loaded range', () => {
    const ensureRange = vi.fn().mockResolvedValue(undefined);
    const manager = new SidebarManager(
      () => mockMainWindow,
      () => mockAccountsManager,
      settingsStore,
      noAccountsFallback,
      () => ({ ensureRange, getEvents: () => new Map() }) as unknown as CalendarService,
    );
    manager.updateAccounts([
      {
        id: 'acc_personal' as AccountId,
        name: 'Personal',
        email: 'person@example.com',
        color: '#4285f4',
        calendarIds: ['person@example.com'],
        partition: 'persist:test',
      },
    ]);

    const target = new Date('2028-06-01T00:00:00');
    manager.handleSidebarAction('sidebarEnsureRange', String(target.getTime()));

    const [start, end] = ensureRange.mock.calls.at(-1) as [Date, Date];
    expect(end.getTime()).toBeGreaterThan(target.getTime());
    expect(start.getTime()).toBeLessThan(target.getTime());
  });

  it('refuses a range that runs backwards, or outside the calendar century', () => {
    const manager = new SidebarManager(
      () => mockMainWindow,
      () => mockAccountsManager,
      settingsStore,
      noAccountsFallback,
    );
    manager.attach(mockMainWindow);
    manager.updateAccounts([
      {
        id: 'acc_personal' as AccountId,
        name: 'Personal',
        email: 'person@example.com',
        color: '#4285f4',
        calendarIds: ['person@example.com'],
        partition: 'persist:test',
      },
    ] as never);

    const before = sidebarUpdateData.mock.calls.length;
    manager.setRange('2027-06-14', '2027-02-14');
    manager.setRange('1800-01-01', '1800-02-01');
    expect(sidebarUpdateData.mock.calls.length).toBe(before);

    // A sane range still lands.
    manager.setRange('2026-12-14', '2027-02-14');
    expect(sidebarUpdateData.mock.calls.length).toBe(before + 1);
  });

  it('covers the month in view when the report carries no date', () => {
    // A report without a date must not leave the previous view's window in place, which for
    // Schedule is a year wide and starts in another month.
    const ensureRange = vi.fn().mockResolvedValue(undefined);
    const manager = new SidebarManager(
      () => mockMainWindow,
      () => mockAccountsManager,
      settingsStore,
      noAccountsFallback,
      () => ({ ensureRange, getEvents: () => new Map() }) as unknown as CalendarService,
    );
    manager.attach(mockMainWindow);
    manager.updateAccounts([
      {
        id: 'acc_personal' as AccountId,
        name: 'Personal',
        email: 'person@example.com',
        color: '#4285f4',
        calendarIds: ['person@example.com'],
        partition: 'persist:test',
      },
    ] as never);

    manager.setRange('2026-12-14', '2027-02-14');
    manager.setTimeframe('month');

    const [start, end] = ensureRange.mock.calls.at(-1) as [Date, Date];
    const today = new Date();
    const monthStart = new Date(today.getFullYear(), today.getMonth(), 1);
    const monthEnd = new Date(today.getFullYear(), today.getMonth() + 1, 0, 23, 59, 59, 999);
    expect(start.getTime()).toBeLessThanOrEqual(monthStart.getTime());
    expect(end.getTime()).toBeGreaterThanOrEqual(monthEnd.getTime());
  });

  it('draws the first frame from the weekday Google last reported for the account', () => {
    mockLoadSettings.mockReturnValue({
      sidebarVisible: true,
      isCalendarCollapsed: false,
      lastActiveAccountId: 'acc_personal',
      firstWeekdayByAccount: { acc_personal: 1 },
    });
    const manager = new SidebarManager(
      () => mockMainWindow,
      () => mockAccountsManager,
      settingsStore,
      noAccountsFallback,
    );

    manager.attach(mockMainWindow);

    expect(sidebarSetViewMode).toHaveBeenCalledWith('day', undefined, 1);
  });

  it('remembers the reported weekday per account and republishes when it changes', () => {
    const manager = new SidebarManager(
      () => mockMainWindow,
      () => mockAccountsManager,
      settingsStore,
      noAccountsFallback,
    );

    manager.setTimeframe('week', '2026-11-04', 1);
    expect(sidebarSetViewMode).toHaveBeenCalledWith('week', '2026-11-04', 1);
    expect(mockSaveSetting).toHaveBeenCalledWith('firstWeekdayByAccount', { acc_personal: 1 });

    // Changing Start of the week in Google re-lays the grid out without moving the date,
    // so the date alone is not enough to decide whether anything changed.
    manager.setTimeframe('week', '2026-11-04', 2);
    expect(sidebarSetViewMode).toHaveBeenCalledWith('week', '2026-11-04', 2);
    expect(mockSaveSetting).toHaveBeenCalledWith('firstWeekdayByAccount', { acc_personal: 2 });
  });

  it('re-reads the weekday when the account changes', () => {
    mockLoadSettings.mockReturnValue({
      sidebarVisible: true,
      isCalendarCollapsed: false,
      lastActiveAccountId: 'acc_personal',
      firstWeekdayByAccount: { acc_work: 7 },
    });
    const manager = new SidebarManager(
      () => mockMainWindow,
      () => mockAccountsManager,
      settingsStore,
      noAccountsFallback,
    );
    manager.setTimeframe('week', '2026-11-04', 1);

    // The new account's own Start of the week, which can differ from the one on screen.
    vi.mocked(mockAccountsManager.getActiveAccountId).mockReturnValue('acc_work' as AccountId);
    manager.updateAccounts([{ id: 'acc_work' as AccountId } as CalendarAccount]);

    expect(sidebarSetViewMode).toHaveBeenLastCalledWith('week', '2026-11-04', 7);
  });

  it('serializes events and accounts and pushes to native addon', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-14T08:00:00Z'));
    try {
      const manager = new SidebarManager(
        () => mockMainWindow,
        () => mockAccountsManager,
        settingsStore,
        noAccountsFallback,
      );

      const accounts: CalendarAccount[] = [
        {
          id: 'acc_personal' as AccountId,
          name: 'Personal',
          email: 'person@example.com',
          color: '#4285f4',
          calendarIds: ['person@example.com'],
          partition: 'persist:test',
        },
      ];

      const events = new Map<AccountId, NormalizedCalendarEvent[]>([
        [
          'acc_personal' as AccountId,
          [
            {
              id: 'evt_1',
              summary: 'Team Standup',
              startTime: new Date('2026-10-14T09:00:00Z'),
              endTime: new Date('2026-10-14T09:30:00Z'),
              isAllDay: false,
              calendarIds: ['person@example.com'],
              attendees: [],
              eventType: 0,
              webUrl: 'https://calendar.google.com/event?eid=123',
              created: null,
              updated: null,
              conferenceUrl: 'https://meet.google.com/abc-defg-hij',
              myResponseStatus: 0,
              reminders: 'unknown',
            },
          ],
        ],
      ]);

      manager.updateAccounts(accounts);
      manager.updateEvents(events);

      expect(sidebarUpdateData).toHaveBeenCalled();
      const lastCallJson = JSON.parse(sidebarUpdateData.mock.calls.at(-1)![0]);
      expect(lastCallJson.accounts).toHaveLength(1);
      expect(lastCallJson.events).toHaveLength(1);
      expect(lastCallJson.events[0].summary).toBe('Team Standup');
      expect(lastCallJson.events[0].conferenceUrl).toBe('https://meet.google.com/abc-defg-hij');
    } finally {
      vi.useRealTimers();
    }
  });

  it('handles sidebar actions: date selection, event open, join call, delete, task, rsvp, and refresh', () => {
    const mockCalendarService = {
      openDeepLink: vi.fn(),
      deleteEvent: vi.fn(),
      setTaskCompleted: vi.fn(),
      answerRsvp: vi.fn(),
      pollNow: vi.fn(),
      joinCall: vi.fn(),
    };

    const manager = new SidebarManager(
      () => mockMainWindow,
      () => mockAccountsManager,
      settingsStore,
      noAccountsFallback,
      () => mockCalendarService as unknown as CalendarService,
    );

    // 1. Date select does not force web navigation
    manager.handleSidebarAction('sidebarSelectDate', '2026-10-14');
    expect(mockAccountsManager.navigateToDate).not.toHaveBeenCalled();

    // 2. Open event delegates to calendarService.openDeepLink
    const events = new Map<AccountId, NormalizedCalendarEvent[]>([
      [
        'acc_personal' as AccountId,
        [
          {
            id: 'evt_special',
            summary: 'Key Meeting',
            startTime: new Date('2026-10-14T10:00:00Z'),
            endTime: new Date('2026-10-14T11:00:00Z'),
            isAllDay: false,
            calendarIds: ['person@example.com'],
            attendees: [],
            eventType: 0,
            webUrl: 'https://calendar.google.com/event?eid=special',
            created: null,
            updated: null,
            myResponseStatus: 0,
            reminders: 'unknown',
          },
        ],
      ],
    ]);
    manager.updateEvents(events);
    manager.handleSidebarAction('sidebarOpenEvent', 'acc_personal:evt_special');
    expect(mockAccountsManager.switchAccount).toHaveBeenCalledWith(
      'acc_personal',
      new Date('2026-10-14T10:00:00Z'),
    );
    expect(mockCalendarService.openDeepLink).toHaveBeenCalled();

    manager.handleSidebarAction('sidebarPopOutEvent', 'acc_personal:evt_special');
    expect(mockAccountsManager.editEventInWindow).toHaveBeenCalledWith('acc_personal', 'special');

    // 3. Join call
    // Through the service, which owns the native-client check and the browser profile.
    manager.handleSidebarAction(
      'sidebarJoinCall',
      'acc_personal|https://meet.google.com/xyz-uvw-rst',
    );
    expect(mockCalendarService.joinCall).toHaveBeenCalledWith(
      'https://meet.google.com/xyz-uvw-rst',
      'acc_personal',
    );

    // 4. Delete event
    manager.handleSidebarAction('sidebarDeleteEvent', 'acc_personal:evt_special');
    expect(mockCalendarService.deleteEvent).toHaveBeenCalledWith('acc_personal', 'evt_special');

    // 5. Complete task
    manager.handleSidebarAction('sidebarCompleteTask', 'acc_personal:evt_special:true');
    expect(mockCalendarService.setTaskCompleted).toHaveBeenCalledWith(
      'acc_personal',
      'evt_special',
      true,
    );

    // 6. RSVP
    manager.handleSidebarAction('sidebarRsvp', 'acc_personal:evt_special:yes');
    expect(mockCalendarService.answerRsvp).toHaveBeenCalledWith(
      'acc_personal',
      'evt_special',
      'yes',
    );

    // 7. Refresh
    manager.handleSidebarAction('sidebarRefresh', '');
    expect(mockCalendarService.pollNow).toHaveBeenCalled();
  });

  it('relays transparency and appearance updates to native addon', () => {
    const manager = new SidebarManager(
      () => mockMainWindow,
      () => mockAccountsManager,
      settingsStore,
      noAccountsFallback,
    );

    manager.setTransparency(false, false);
    expect(sidebarSetTransparency).toHaveBeenCalledWith(false, false);

    manager.setTransparency(true, true);
    expect(sidebarSetTransparency).toHaveBeenCalledWith(true, true);
  });

  it('assigns authentic calendar colors rather than account fallback colors to events', () => {
    // Dated off the clock. The payload drops anything outside a window that starts 30 days
    // back, so a written-out date stops being inside it a month later and the events these
    // assertions look for are filtered out of the payload.
    const day = new Date(Date.now() - 86_400_000);
    day.setUTCHours(0, 0, 0, 0);
    const at = (hour: number): Date => new Date(day.getTime() + hour * 3_600_000);
    const manager = new SidebarManager(
      () => mockMainWindow,
      () => mockAccountsManager,
      settingsStore,
      noAccountsFallback,
    );

    const account: CalendarAccount = {
      id: 'acc_1' as AccountId,
      name: 'Personal',
      partition: 'persist:magical_acc_1',
      color: '#0096ff', // Account color (Blue)
      email: 'alex@example.com',
      calendarIds: ['alex@example.com', 'work@example.com'],
      calendars: [
        { id: 'alex@example.com', name: 'Personal Cal', color: '#f1c40f' }, // Yellow
        { id: 'work@example.com', name: 'Work Cal', color: '#7cb342' }, // Green
      ],
    };

    const event1: NormalizedCalendarEvent = {
      id: 'evt_personal',
      summary: 'Personal Item',
      startTime: at(10),
      endTime: at(11),
      isAllDay: false,
      calendarIds: ['alex@example.com'],
      attendees: [],
      eventType: 0,
      created: null,
      updated: null,
      webUrl: '',
      myResponseStatus: 0,
      reminders: 'unknown',
    };

    const event2: NormalizedCalendarEvent = {
      id: 'evt_work',
      summary: 'Work Meeting',
      startTime: at(14),
      endTime: at(15),
      isAllDay: false,
      calendarIds: ['work@example.com'],
      attendees: [],
      eventType: 0,
      created: null,
      updated: null,
      webUrl: '',
      myResponseStatus: 0,
      reminders: 'unknown',
    };

    manager.updateAccounts([account]);
    manager.updateEvents(new Map([['acc_1' as AccountId, [event1, event2]]]));

    expect(sidebarUpdateData).toHaveBeenCalled();
    const payload = JSON.parse(sidebarUpdateData.mock.calls.at(-1)![0]) as SerializedTrayPayload;
    expect(payload.calendars).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'alex@example.com', colorHex: '#f1c40f' }),
        expect.objectContaining({ id: 'work@example.com', colorHex: '#7cb342' }),
      ]),
    );

    const pEvt = payload.events.find((e) => e.id === 'evt_personal');
    const wEvt = payload.events.find((e) => e.id === 'evt_work');
    expect(pEvt?.colorHex).toBe('#f1c40f'); // Calendar color (Yellow), not account color (#0096ff)
    expect(wEvt?.colorHex).toBe('#7cb342'); // Calendar color (Green), not account color (#0096ff)
  });

  it('drops events whose account is gone from the sidebar payload', () => {
    const day = new Date(Date.now() - 86_400_000);
    day.setUTCHours(0, 0, 0, 0);
    const manager = new SidebarManager(
      () => mockMainWindow,
      () => mockAccountsManager,
      settingsStore,
      noAccountsFallback,
    );

    manager.updateAccounts([
      {
        id: 'acc_1' as AccountId,
        name: 'Personal',
        partition: 'persist:magical_acc_1',
        color: '#0096ff',
      },
    ]);
    manager.updateEvents(
      new Map([
        [
          'acc_removed' as AccountId,
          [
            {
              id: 'evt_orphan',
              summary: 'Orphan',
              startTime: new Date(day.getTime() + 10 * 3_600_000),
              endTime: new Date(day.getTime() + 11 * 3_600_000),
              isAllDay: false,
              calendarIds: ['gone@example.com'],
              attendees: [],
              eventType: 0,
              created: null,
              updated: null,
              webUrl: '',
              myResponseStatus: 0,
              reminders: 'unknown',
            },
          ],
        ],
      ]),
    );

    const payload = JSON.parse(sidebarUpdateData.mock.calls.at(-1)![0]) as SerializedTrayPayload;
    expect(payload.events).toEqual([]);
  });

  it('sends the stored filter revision with the sidebar payload', () => {
    const manager = new SidebarManager(
      () => mockMainWindow,
      () => mockAccountsManager,
      settingsStore,
      noAccountsFallback,
    );
    mockLoadSettings.mockReturnValue({
      sidebarVisible: true,
      isCalendarCollapsed: false,
      hiddenCalendarsRevision: 4,
      showCompletedTasks: false,
      showDeclinedEvents: false,
    });

    manager.updateAccounts([
      {
        id: 'acc_personal' as AccountId,
        name: 'Personal',
        email: 'person@example.com',
        color: '#4285f4',
        calendarIds: ['person@example.com'],
        partition: 'persist:test',
      },
    ]);

    const payload = JSON.parse(sidebarUpdateData.mock.calls.at(-1)![0]) as SerializedTrayPayload;
    expect(payload.hiddenCalendarsRevision).toBe(4);
    expect(payload.showCompletedTasks).toBe(false);
    expect(payload.showDeclinedEvents).toBe(false);
  });

  it('bumps the filter revision when the sidebar changes the filter', () => {
    const manager = new SidebarManager(
      () => mockMainWindow,
      () => mockAccountsManager,
      settingsStore,
      noAccountsFallback,
    );
    const onFilterChanged = vi.fn();
    manager.onFilterChanged = onFilterChanged;

    manager.handleSidebarAction(
      'sidebarFilterChanged',
      JSON.stringify([{ accountId: 'acc_personal', calendarId: 'cal_holidays' }]),
    );

    expect(mockSaveSetting).toHaveBeenCalledWith('hiddenCalendars', [
      { accountId: 'acc_personal', calendarId: 'cal_holidays' },
    ]);
    expect(mockSaveSetting).toHaveBeenCalledWith('hiddenCalendarsRevision', 1);
    expect(onFilterChanged).toHaveBeenCalled();
  });

  it('persists the completed-task toggle made in the sidebar', () => {
    const manager = new SidebarManager(
      () => mockMainWindow,
      () => mockAccountsManager,
      settingsStore,
      noAccountsFallback,
    );
    const onFilterChanged = vi.fn();
    manager.onFilterChanged = onFilterChanged;

    manager.handleSidebarAction('sidebarSetShowCompletedTasks', 'false');

    expect(mockSaveSetting).toHaveBeenCalledWith('showCompletedTasks', false);
    expect(onFilterChanged).toHaveBeenCalled();
  });

  it('persists the declined-event toggle made in the sidebar', () => {
    const manager = new SidebarManager(
      () => mockMainWindow,
      () => mockAccountsManager,
      settingsStore,
      noAccountsFallback,
    );
    const onFilterChanged = vi.fn();
    manager.onFilterChanged = onFilterChanged;

    manager.handleSidebarAction('sidebarSetShowDeclinedEvents', 'false');

    expect(mockSaveSetting).toHaveBeenCalledWith('showDeclinedEvents', false);
    expect(onFilterChanged).toHaveBeenCalled();
  });

  it('asks the poller for events around an agenda scroll and widens the payload', () => {
    const ensureRange = vi.fn().mockResolvedValue(undefined);
    const manager = new SidebarManager(
      () => mockMainWindow,
      () => mockAccountsManager,
      settingsStore,
      noAccountsFallback,
      () => ({ ensureRange, getEvents: () => new Map() }) as unknown as CalendarService,
    );
    manager.updateAccounts([
      {
        id: 'acc_personal' as AccountId,
        name: 'Personal',
        email: 'person@example.com',
        color: '#4285f4',
        calendarIds: ['person@example.com'],
        partition: 'persist:test',
      },
    ]);

    const target = new Date('2026-12-03T12:00:00Z');
    manager.handleSidebarAction('sidebarEnsureRange', String(target.getTime()));

    expect(ensureRange).toHaveBeenCalledTimes(1);
    const [start, end] = ensureRange.mock.calls[0] as [Date, Date];
    expect(start.getTime()).toBeLessThan(target.getTime());
    expect(end.getTime()).toBeGreaterThan(target.getTime());
    expect(sidebarUpdateData).toHaveBeenCalled();
  });

  it('pushes only the filter fields for a live toggle', () => {
    const manager = new SidebarManager(
      () => mockMainWindow,
      () => mockAccountsManager,
      settingsStore,
      noAccountsFallback,
    );

    manager.pushFilterState();

    const payload = JSON.parse(sidebarUpdateData.mock.calls.at(-1)![0]) as SerializedTrayPayload;
    expect(payload).toHaveProperty('hiddenCalendarsRevision');
    expect(payload).toHaveProperty('showCompletedTasks');
    expect(payload).toHaveProperty('showDeclinedEvents');
    expect(payload).not.toHaveProperty('events');
  });

  it('relays grid scroll position to native addon when sidebar is visible', () => {
    const manager = new SidebarManager(
      () => mockMainWindow,
      () => mockAccountsManager,
      settingsStore,
      noAccountsFallback,
    );

    manager.setScrollPosition(9.5, 48, 196, 619, 64);
    expect(sidebarSetScrollPosition).toHaveBeenCalledWith(9.5, 48, 196, 619, 64);
  });
});
