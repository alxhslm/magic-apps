import type { AccountId } from '@magic-apps/core';

/** One calendar on one account, which is what it takes to name a calendar; `TrayModel.swift`
 *  models the same pair as `CalendarRef`. */
export interface CalendarRef {
  accountId: AccountId;
  calendarId: string;
}

export interface MagicalSettings {
  theme: 'system' | 'light' | 'dark';
  launchAtLogin: boolean;
  /**
   * Which browser opens event links and browser-joined calls. `system` hands the URL to macOS.
   *
   * One setting for the app: the browser is where someone works, while the per-account
   * variable is the Chromium profile.
   */
  openLinksIn: string;
  transparentBackground: boolean;
  /** Hides Google's companion rail, the same thing Magimail's setting of this
   *  name hides in Gmail — both are `[role="complementary"]`. */
  hideSidebar: boolean;
  /**
   * Hides the top-right Calendar/Tasks switcher.
   *
   * Off by default; the full-screen Tasks view is Google's own page and Magical does
   * not style it, but hiding the switcher is the user's call. The companion rail's
   * Tasks icon still opens it directly either way.
   */
  hideTasksTab: boolean;
  addEventAccountPicker: 'ask' | 'active';
  /**
   * Minutes an account may sit inactive before its renderer is released.
   * 0 keeps every visited account loaded for the lifetime of the app.
   */
  inactiveAccountSuspendMinutes: number;
  /** Whether meeting alerts fire at all. */
  meetingAlertsEnabled: boolean;
  /** Minutes before a meeting starts to alert. */
  meetingAlertLeadMinutes: number;
  /**
   * Open Zoom and Teams calls in the browser rather than handing them to the native app.
   *
   * The native hand-off is the default because it skips a redirect and a prompt, but it
   * is wrong for anyone who is signed into the meeting's tenant in a browser profile and
   * not in the desktop client.
   */
  alwaysJoinInBrowser: boolean;
  /** Open Todoist task and project links in the Todoist app, falling back to the browser. */
  openTodoistLinksInApp: boolean;
  /** Whether the native companion sidebar in the main window is visible. */
  sidebarVisible: boolean;
  /** Last active calendar timeframe mode (day, week, month, etc.). */
  lastTimeframe?: string;
  /** Last active anchor date string (yyyy-MM-dd). */
  lastDateStr?: string;
  /** Whether the mini calendar month grid in the menu bar tray is collapsed. */
  isCalendarCollapsed: boolean;
  /** Whether the menu bar status item is shown. */
  showMenuBarIcon: boolean;
  /** What is displayed next to the menu bar status item icon. */
  menuBarDisplayMode: 'nextEvent' | 'dayOfMonth' | 'dayAndMonth' | 'iconOnly';
  /** Tint the next event's bar in the menu bar with its account's colour. */
  showMenuBarAccountColor: boolean;
  /**
   * Calendars the user has hidden in the menu bar popover's filter.
   *
   * Held here rather than in the surfaces, so a crash or a rebuild cannot lose it; a filter
   * that forgets itself every time reads as broken.
   *
   * Each entry names the account as well as the calendar, because a calendar id does not
   * identify a calendar on its own: Google gives Birthdays, Tasks and each locale's
   * holidays the same id in every account.
   */
  hiddenCalendars: CalendarRef[];
  /**
   * Monotonic version of `hiddenCalendars`, bumped on every save.
   *
   * The menu bar popover and the companion sidebar run in different processes and each
   * toggles its own copy optimistically. Both receive the stored set on every push, so
   * without an order an update already in flight when the user toggles would undo it,
   * while a permanent "this session's choice wins" latch would ignore the other surface
   * for the rest of the run. Each surface applies a push only when the revision moves
   * forward.
   */
  hiddenCalendarsRevision: number;
  /**
   * Calendars the user has muted for meeting alerts and invitation banners.
   *
   * Held here so alerts stay muted across restarts.
   * Empty by default, so every calendar raises alerts until explicitly turned off.
   *
   * Each entry is `accountId|calendarId` (`calendarAlertKey`), because Google gives
   * Birthdays, Tasks and each locale's holidays the same id in every account. A bare
   * calendar id is the older shape and still mutes in every account, so a mute saved
   * before the account was part of the key keeps working.
   */
  disabledAlertCalendarIds: string[];
  /**
   * What the Dock badge counts, mirroring Magimail's setting of the same name.
   *
   * `'allPending'` is every invitation still awaiting a reply. `'newInvitations'` is the
   * unread arrivals — what arrived while you were away and has not been answered or marked
   * read — leaving the backlog out. The setting reads as "All outstanding invitations" and
   * "Unread invitations"; the stored value keeps its original name. See
   * `docs/magical/rsvp.md#what-the-badge-counts`.
   */
  dockBadgeMode: 'allPending' | 'newInvitations';
  /**
   * Whether to offer, at launch, to become the app macOS opens `.ics` files with.
   *
   * Only the asking is stored. Whether Magical actually holds the type is read from
   * LaunchServices every time, because the user can change it in Finder and a remembered
   * answer would be wrong the moment they did.
   */
  askAboutDefaultCalendarApp: boolean;
  /** Whether to show completed tasks in the menu bar popover agenda and widgets. */
  showCompletedTasks: boolean;
  /** Whether to show declined events in the sidebar, menu bar popover and widgets. */
  showDeclinedEvents: boolean;
  /**
   * The account that was on screen when the app last quit.
   *
   * Not a preference the user sets: it is the state a normal cold launch restores,
   * so a two-account install does not come back on whichever account happens to be
   * first in `accounts.json`. Empty means never recorded; an id that no longer names
   * an account is ignored rather than resurrected.
   */
  lastActiveAccountId: string;
  /**
   * The first weekday each Google account's grid starts its weeks on, as Apple's
   * `.weekday` number (1 = Sunday … 7 = Saturday), keyed by account id.
   *
   * Google keeps Start of the week per account and defaults it to the locale, and the
   * Calendar API does not expose it, so the only source is the grid drawn beside the
   * sidebar. Storing it is what lets the first frame show the right week instead of
   * guessing from the Mac and correcting a moment later.
   *
   * Per account because two accounts can hold different values, and it can go stale
   * while Magical is closed, since the setting syncs across devices: the first grid
   * report of a session corrects it and writes the new value back.
   */
  firstWeekdayByAccount: Record<string, number>;
}
