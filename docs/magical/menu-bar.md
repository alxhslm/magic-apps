# Menu bar

Magical's status item and popover read the state in `tray.update` and send their actions back to
`menubar-manager.ts`. This page covers Magical's title modes, the data the popover draws, its filter
and health reporting, and the constraints on rendering it. The shared item and popover mechanism is
in [`../shared/menu-bar.md`](../shared/menu-bar.md).

```mermaid
flowchart LR
  Poller["calendar-service.ts"] -->|trayUpdate| Dylib["libMagicalNative → MenuBarController"]
  Dylib --> Item["NSStatusItem title"]
  Dylib --> Popover["NSPopover → TrayPopoverView"]
  Popover -->|"tray.rsvp, tray.focusEvent, …"| Main["menubar-manager.ts"]
```

Opening the popover never waits on a request, because everything it shows arrived in the last push.
`tray.popoverOpened` asks `CalendarService.refreshIfStale()` for a fresh poll with a one-minute
cooldown, avoiding redundant polls when opening right after startup or a recent poll.

## Popover lifetime and size

`MenuBarController` reuses its `NSPopover` and `NSHostingController` across presentations instead of
rebuilding them on each click. `showMenuBarIcon` decides whether the status item exists at all:
turning it off calls `trayDestroy` on the addon, and back on calls `trayCreate`.

`TrayPopoverMetrics` holds the popover's size so the `NSPopover` and the SwiftUI view inside it cannot
disagree about it. The width is `defaultWidth`, 340pt. The height is
`height(isCalendarCollapsed:)`, 672pt with the grid expanded and 492pt collapsed, so the chevron
shortens the popover. Both the popover's `contentSize` and the view's own frame take those values.

## Status item title

`MenuBarController.content(scale:appearance:)` builds an attributed string from `TrayModel`, and
`updateTitle()` redraws it on every `tray.update` and on a 30-second timer. `menuBarDisplayMode` picks
the content.

| Mode          | Draws                | Notes                                           |
| :------------ | :------------------- | :---------------------------------------------- |
| `iconOnly`    | nothing              | The default. Any unrecognised value lands here. |
| `dayOfMonth`  | `16`                 |                                                 |
| `dayAndMonth` | `Wed 16 Sep`         |                                                 |
| `nextEvent`   | `▌ 14m: Design Sync` | Nothing once the day's meetings are done.       |

`MenuBarTitle.image` draws the glyph, the words and the account-colour bar into one image. The
shared glyph and dimming rules are in
[`../shared/menu-bar.md#glyph`](../shared/menu-bar.md#glyph) and
[`../shared/menu-bar.md#dimming-on-an-inactive-display`](../shared/menu-bar.md#dimming-on-an-inactive-display).

### Next event and the account-colour bar

`TrayModel.nextEvent(within:)` returns the meeting under way, or the next one left today, skipping
all-day and completed entries. It never returns tomorrow's, because late in the evening a countdown to
tomorrow's stand-up reads as though it were about to start.

`within` is the only thing the title and the hero band differ on: the band passes `240` and stops at
four hours, while the title passes `nil` and takes whatever is left today. Bounding the title would
blank it mid-afternoon and bring it back later. With nothing left today the title is empty, leaving the
glyph alone.

The leading bar takes the colour of the event's account, not the event's own `colorHex`;
`showMenuBarAccountColor` drops it. `AccountBar.image(hex:)` draws it as a 3×11pt capsule and
`MenuBarTitle.attachment` inlines it, so it sits on the capitals of the title beside it. The summary is
truncated to sixteen characters.

The title reads `filteredEvents`, so hiding a calendar hides it from the title too.
`onCalendarFilterChanged` redraws the title as the toggle is made, rather than leaving it counting down
to a hidden meeting until the next push. When meetings run back-to-back or overlap, the meeting that
started most recently takes priority so the Join button and title advance immediately to the new call.

### Countdown

`TrayCountdown` turns one minute count into the two registers the tray needs: `compact` (`Now`, `12m`,
`1h`, `1h 20m`) for the status item, and `label` (`NOW`, `IN 1 MIN`, `IN 12 MINS`, `IN 1 HR 20 MINS`)
for the hero band. Both split the number the same way.

A 30-second `Timer` re-renders the title, added in `.common` run loop modes so it keeps firing while a
menu is tracking and invalidated on `destroy()`. In addition, `MenuBarController` schedules a precise
transition timer at the next boundary where an event starts or ends (`nextScheduleTransitionDate`), so
back-to-back meetings and newly starting calls advance immediately on schedule rather than waiting for
the next periodic tick.

`MenuBarTitle.countdownWidth` measures the countdown's longest reading, `00h 00m`, and the renderer
reserves the difference. The width rule is in
[`../shared/menu-bar.md#sizing-the-status-item`](../shared/menu-bar.md#sizing-the-status-item).

## Popover

### Data

`TrayModel.update(from:)` unpacks the last `tray.update` into the state every surface reads:

| Payload key                                                                                 | Sets                                                              |
| :------------------------------------------------------------------------------------------ | :---------------------------------------------------------------- |
| `accounts`                                                                                  | `accounts`: id, name, colour, unread count, `needsAuth`.          |
| `calendars`                                                                                 | `explicitCalendars`, dropping entries with no account id.         |
| `events`                                                                                    | `events`, within the 1900–2100 span, sorted, no empty account id. |
| `activeAccountId`                                                                           | `selectedAccountId`, cleared when it names no account.            |
| `hiddenCalendars`                                                                           | `disabledCalendars`, the persisted filter.                        |
| `hiddenCalendarsRevision`                                                                   | The version of the filter this push carries.                      |
| `isCalendarCollapsed`, `isOffline`, `isRestricted`, `lastSyncedAt`                          | The matching flags and the banner's age.                          |
| `menuBarDisplayMode`, `showMenuBarAccountColor`, `showCompletedTasks`, `showDeclinedEvents` | The title's and the agenda's settings.                            |

`buildTrayPayload()` in `tray-payload.ts` filters events to a bounded window (by default 30 days
past to 60 days ahead) rather than transmitting the full multi-year cache, and `pushUpdate()` drops
redundant pushes when the serialised payload matches the previous one. `TrayModel.update(from:)` checks equality before mutating
`@Published` fields so unchanged properties do not invalidate SwiftUI views.

`filteredEvents` is the one list the title, the hero band, the agenda and the mini-month dots all read,
so hiding a calendar hides an event from every one of them at once. An event held by several calendars
goes only when every one of them is hidden.

A filter toggle is pushed as a filter-only `tray.update` carrying `hiddenCalendars`,
`hiddenCalendarsRevision`, `showCompletedTasks` and `showDeclinedEvents`, not the event list. `TrayModel.update` applies the
keys it is given, so the checkbox moves as soon as the click is saved instead of waiting for every
event to be serialised. The full payload follows for the widget cache.

`TrayModel.scheduleFeedItems` groups `filteredEvents` by day and inserts month headers and
empty-period dividers between the groups. Scrolling near either boundary or navigating months calls
`tray.ensureRange`, widening the visible window before the next push.

### Header

`TrayPopoverView.header` holds the `BrandMark`, the calendar filter menu, a New Event button
(`calendar.badge.plus`) that sends `tray.openQuickAdd`, and a gear menu with **Show Completed
Tasks**, **Show Declined Events**, **Refresh Calendars** on ⌘R, **Preferences…** and **Quit
Magical**.

There is no refresh button in the bar. Polling runs on its own and the popover re-polls a stale cache as
it opens, so the gear item is only there to force a poll, and it disables itself while one is running.

**Preferences…** sends `tray.openSettings` and lets the main process open the window, even though the
window is in the same process. The settings, the account list and the version all live in the
JavaScript side, and the window holds only what the last push carried, so opening it from the
popover directly would show the built-in defaults. `openSettingsWindow` in
`apps/magical/src/settings.ts` pushes all three with the request.

### Search field

`TraySearchField` is a native `NSSearchField` at the top of the content. It carries no local filtering:
submitting hands the query to the main window, which navigates Google Calendar to
`/calendar/r/search?q=…`.

The placeholder names the account the search runs in (`Search Work — opens in app`), because a Google
Calendar search runs within one account's web session. It defaults to the active account, or the first
if none is active. With more than one account, `searchMenuTemplate` puts a native dropdown on the
search icon listing each account with its `AccountDot` and a checkmark on the selected one. Return
closes the popover and sends `tray.search` with the query and the chosen account.

### Hero band

The band is drawn when `TrayModel.heroNextEvent` returns a meeting already running or one starting
within four hours. It renders the countdown from `TrayCountdown.label`, the times and the conference
service, then the title with a `.borderedProminent` **Join** carrying `video.fill`. Join hands the link
to `tray.joinCall`; what that does is in
[`conference-links.md`'s From web URL to desktop client](conference-links.md#from-web-url-to-desktop-client).

A popover shown from a status item does not become key on its own, and AppKit greys an accent-coloured
control whose window is not key. `MenuBarController.showPopover()` calls `makeKey()` on the popover's
window rather than activating Magical, which keeps the accent fill and puts ⌘R within reach, and
`TrayProminentButton` pins `.controlActiveState` to `.active` for a window that loses key while on
screen.

### Mini-month grid

Seven columns starting on the Mac's first day of the week, with neighbouring months' days filling the
grid out. The widgets match it. See
[`time-and-locale.md`](time-and-locale.md#first-day-of-the-week).
Each day shows up to four dots, one per distinct calendar colour with an event that day, from
`TrayModel.densityDotsByDay`. Today carries a solid disc and the selection a ring, so the two states
compose. Clicking a day calls `requestScrollTo(date:)`, and scrolling the agenda calls `selectDate(_:)`,
both across month boundaries. Hovering a day's events in the agenda draws that day as the selection
(`hoveredDate`) and moves the grid to its month, without changing the selected date or asking the
agenda to scroll. The companion sidebar does the same.

### Month header

`model.displayedMonthTitle` sits on the left, with a disclosure chevron before it that toggles
`isCalendarCollapsed` through `tray.setCalendarCollapsed`, persisted in settings. Clicking the title
calls `jumpToToday()`, which scrolls the agenda to the now rule rather than to the top of the day,
where the morning's finished meetings are. The arrows on the right call `previousMonth()` and
`nextMonth()`, each asking for `tray.ensureRange` when the new month falls outside the cached range.

### Agenda

`ScheduleAgendaView` hosts an AppKit `NSScrollView` and `NSTableView`: the day groups, month headers and
empty-period dividers are table rows, and the table reuses a small pool of row views instead of SwiftUI
building a card view graph per visible row. `AgendaTableLayout` measures each row from the same card
metrics `EventCardView` uses, so row heights are known before scrolling. Each card is an AppKit view
whose content and status surface are separate layers: hover repaints only the surface, and one tracking
area over the scroll view handles card hover, day hover and the Meet and location buttons. On today, a
red rule marks the current time, drawn with the card content rather than on a timer, with the meeting
under way above it.

Topmost visible day detection reads the table row under the top edge anchor to drive the mini-calendar
date selection as the user scrolls. A day is topmost while its block spans the top edge of the scroll
view, not while its midpoint passes it. The sticky date gutter is one overlay above the table while a
day spans the top edge; row gutters stay still with their cells. During feed updates or programmatic
jumps, scroll-tracking callbacks (`onDayScrolledIntoView`) are suppressed so background refreshes do
not drag `displayedMonthDate` away from the month currently in view.

A programmatic jump uses the target row's exact rectangle rather than estimated heights. Date jumps
top-align; centring is reserved for the now rule when today has a day row. An empty today has no now
rule and top-aligns its gap divider like any other date. The popover clears the agenda's per-appearance
scroll state on close and always requests today when it opens, so reopening returns to today even when
the previous request already named today. The sidebar renders the same view and scroll logic, and its
log lines carry `source=Sidebar`.

Each card's context menu carries **Edit in New Window**, which opens the event's editor in a window rather
than in the account's view. It is not offered on a task. The full gesture set is in
[`actions.md`](actions.md#editing-an-event-in-its-own-window).

Each card carries the event's times, title, calendar and location. The card and the hero band draw the
RSVP state through `EventStatusStyle` as
[`../shared/design.md`](../shared/design.md#account-colour-language-across-surfaces) defines; the hero
names the state in a chip. Every time and date here, in the
hero and on the now rule, follows the Mac's clock and locale through `TimeDisplay`; the rule, the
formatters and the zone are in
[`time-and-locale.md`](time-and-locale.md). Completed tasks follow
`showCompletedTasks`: switching it off removes them from `filteredEvents` and `nextEvent` with them.
Declined events follow `showDeclinedEvents` in the same way, and both toggles drop their events from
the widget snapshot.
Clicking a card reveals the event, and the secondary-click actions, RSVPs and task controls are in
[`actions.md`](actions.md); revealing an event is
[`actions.md`'s Revealing an event](actions.md#revealing-an-event).

### Footer

A centred **Open Calendar** button sends `tray.openApp`, bringing the main window forward.

## Calendar filter and Focus

The filter lives in the header menu, shown when more than one calendar or a task is available. Toggling
a calendar hides its events from `filteredEvents`, so the dots, the agenda, the hero band and the title
change together. The set persists through `tray.setHiddenCalendars` into `hiddenCalendars`, each entry
naming its account as well as its calendar, because a calendar id alone is not unique across accounts.
The menu bar popover and the companion sidebar are separate Swift models, so each holds its own
`TrayModel`. Both toggle the filter optimistically and both persist through the main process, which
bumps `hiddenCalendarsRevision` on every save and pushes the stored set to both surfaces. A surface
applies a push only when the revision is newer than the last one it saw: an update already in flight
when the user clicks must not undo the click, and a permanent session latch must not ignore the other
surface for the rest of the run. The last write wins, and both panes settle on it.

**Show Completed Tasks** is part of the same shared state, and appears in the filter menu while the
account holds tasks. The sidebar filters its own copy, so its payload carries `showCompletedTasks`
too, and a toggle there reports `sidebarSetShowCompletedTasks`, which is persisted and pushed back to
both surfaces.

**Show Declined Events** is an event-visibility preference rather than a calendar filter, so it sits
in the gear menu, the sidebar settings menu, the status item menu and the Settings window, and not
in the filter menu. It works the same way through `showDeclinedEvents`: the menu bar reports
`tray.setShowDeclinedEvents` and the sidebar reports `sidebarSetShowDeclinedEvents`, and each surface
filters declined events in `filteredEvents`, which also removes them from `nextEvent` and the title.

Every one of those controls reads the synced setting, so changing any of them moves both surfaces.
The settings window keeps its own row as the app-wide preference, and that path pushes both surfaces
too.

Every setting change is echoed back to the settings window with a `settingsUpdate` push after it is saved, so
an open window matches a toggle made in the gear menu, the sidebar settings menu or the status item menu. The window applies the echo with its
change events suppressed, so the echo cannot become a loop. The sidebar and the popover hold their
state in the same process, so neither needs a channel of its own.

A macOS Focus can silence a calendar too, and that set is kept apart from this one. A Focus-silenced
calendar is listed in the menu unticked and not tickable, so the menu still says which calendars exist
and the tick cannot offer a choice the Focus overrules. `showAllCalendars()` gives back the user's own
filter only. The surfaces a silenced calendar loses are in
[`focus-filters.md`'s What a filter silences](focus-filters.md#what-a-filter-silences).

## Event colours

`buildTrayPayload()` in `tray-payload.ts` settles `colorHex` first match winning:

1. The event's own colour, when Google gave it one.
2. The colour of the calendar it is drawn as: the first calendar holding it that the user has not
   hidden.
3. The primary calendar's colour, when it draws as that.
4. The account's own colour, which is what is left when nothing names the calendar.

Step 4 looks coloured rather than broken when it fires, so it is the one to watch. The payload carries
a colour label rather than a hex; [`google-colours.json`](../../apps/magical/src/google-colours.json)
maps that label to the hex Google paints, and it is the only place a colour number becomes a hex.
Calendar colours resolve through the same palette or, for custom colours, unpack the RGB integer
the calendar list carries.

## Offline, sign in required, restricted, and not up to date

`CalendarService` reports each account's last read as `ok`, `stale`, `signed-out`, `restricted`,
`offline` or `unreadable`, together with when that source last read successfully.
`MenuBarManager.setAccountHealth` keeps the latest reading per account and derives the flags into
`tray.update`, pushing only when a reading changes.

At most one banner shows, in the order below.

- **Offline.** `isOffline` is one flag for the whole popover while health is per account, so it is
  claimed only when the app has accounts and every one of them is failing with `offline`.
- **Sign in required.** The account whose read raised `CalendarSessionExpiredError` arrives with
  `needsAuth`. The banner names the account and offers **Sign In**, which sends `tray.showAccount`.
- **Calendar access blocked.** `isRestricted` says Google refused the endpoint by tenant policy. It
  offers no button, because no credential the user can enter lifts an administrator's block; the
  copy points them at their administrator instead.
- **Not up to date.** `lastSyncedAt` is the oldest successful read among the accounts that have stopped
  reading, so the banner names the worst case. It is absent rather than stale once everything reads
  again.

While any banner is up, the agenda withholds its "No events scheduled" placeholder, because a clear day
and a dead network look identical from the agenda.

## Rendering constraints

1. **Opening the popover must not wait on the network.** The addon renders from the state
   `tray.update` last pushed, and `tray.popoverOpened` may trigger a poll whose result arrives after
   the popover is already on screen.
2. **The agenda reuses rows.** `ScheduleAgendaView` uses an AppKit `NSTableView` with `AgendaRowCellView`
   rows, so a feed spanning months across several accounts still scrolls smoothly.
3. **No web views.** The popover is AppKit and SwiftUI throughout. It is drawn in the app process,
   but a `WebContentsView` must never be embedded in it.
