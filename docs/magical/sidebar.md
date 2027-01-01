# Companion sidebar

The companion sidebar is a native SwiftUI pane on the right of the Magical window. It shows the
same period as the Google Calendar view beside it, drawing from the same cache. Google Calendar
decides the period; the sidebar follows it and never moves it.

```mermaid
flowchart LR
    Preload["calendar-preload.ts"] -->|"mode, date, weekday, span"| Accounts["AccountsManager"]
    Accounts -->|"mode, date, weekday"| Sidebar["SidebarManager"]
    Accounts -->|"span"| Service["CalendarService"]
    Service -->|"cached events"| Sidebar
    Sidebar -->|"sidebarSetViewMode, sidebarUpdateData"| Model["SidebarModel"]
```

## Window and content animation

The sidebar slides in and out over 250 ms with a cubic ease-in-out. When the
window is already too wide to resize in place, Magical interpolates the
Calendar WebContentsView width over the same 250 ms with the same curve, so it
stays in lockstep with the sidebar. During a Cocoa window expand or shrink the
account view instead keeps one frozen bounds value until the frame settles.

## View detection

Google Calendar changes period without loading a page, so the preload watches the URL and
`div[data-viewkey]`, then reads the grid.

### Anchor date

The URL does not say which month or week is on screen. A month grid fills its first and last weeks
with days from the neighbouring months, so `/r/month` can be showing any month. The preload reads
the `data-datekey` cells and takes the month holding the most of them. A route date is used when it
falls among the drawn days, which keeps the clicked day selected and ignores a route that lags the
grid on startup. For a month the route date must fall inside the displayed month; otherwise the
grid's month wins, or the earliest drawn day in other views, and today is the fallback when nothing
is drawn.

The same read produces the span of dates the grid drew. In Schedule that span is the sidebar's
window, because the feed is one list of days Google built; in every other view it goes to
`CalendarService` as the range to keep in sync, and the sidebar sets its window from the anchor.

A report is sent only when the mode, the date, the weekday or the span changes. A weekday is
replaced only when a report carries one, because a Day or Schedule grid cannot say which day a week
starts on.

### First weekday

Google stores Start of the week per account, and the sidebar takes it from the earliest cell Google
drew. That keeps the sidebar's week in line with the calendar beside it, so two accounts can
disagree while both are right. The value is stored per account, so the first frame after a switch
does not jump; the Mac's own setting is only the fallback on an account's first launch. Why the menu
bar and the widgets read a different source is in
[`time-and-locale.md`](time-and-locale.md#first-day-of-the-week).

## Views

### What bounds each view

| Google view | Range                                              |
| :---------- | :------------------------------------------------- |
| Month       | Google's; the agenda is limited to the grid's days |
| Year        | Google's; the agenda is limited to the year        |
| Schedule    | Google's loaded range, with arrows to step it      |
| Week, 4-day | Google's; the strip moves one day inside it        |
| Day         | Google's                                           |

Schedule and Year have arrows to step, and a title that acts as a button. Schedule's title returns
to today when the loaded days cover it and to the first of them otherwise; Year's does the same
against the year it draws.

Week and 4-day have a title that selects today, and only while Google's strip holds today. When
Google is showing another week the title is a label, because the strip beside it has no today to
select and the list below shows one chosen day rather than a feed that can scroll away.

Month and Day get no button. Both follow the day or month Google Calendar is showing, so there is
nothing for a click to travel back from.

### Selection and hover

Clicking a day selects it in the sidebar and leaves Google Calendar alone, so a day in the trailing
week can be read without the calendar jumping to it.

Three dates are kept apart on purpose. `selectedDate` is what the highlight follows, `hoveredDate`
is what the pointer is over, and `requestedScrollDate` is what the agenda scrolls to. A scroll sets
the selection but not the scroll request, and hovering sets neither. Merging them feeds the scroll
back into itself and the highlight stops following the agenda.

A scroll request bumps `scrollRequestToken` even when it names the date already requested, so the
month title returns to today after scrolling away. The sidebar and menu bar popover share the same
agenda and scroll rules; see [`menu-bar.md`](menu-bar.md#agenda).

Event actions are in [`actions.md`](actions.md).

### Horizontal scroll

A horizontal swipe over the sidebar moves the selection one day and stops at the edge of the week on
screen. The sidebar consumes the gesture, so the same swipe cannot also change Google Calendar's
period. The monitor that moves the period has to leave a gesture the sidebar has taken.

## Events

### Shared events

The sidebar keys rows on `TrayEvent.id`, the account-scoped identity in
[`calendar-sync.md`'s Event identity across accounts](calendar-sync.md#event-identity-across-accounts).
The time grid, the agenda's all-day rows and its timed clusters use it automatically, and actions
send `eventId` with the account. Keying a row on `eventId` lets SwiftUI collapse two copies while
the layout still reserves a column for both, leaving one half-width card.

### Fetch range and serialised range

Two ranges are in play and they are not the same.

The fetch range is what `CalendarService` reads. The account view reports the span of dates its grid
drew, and `SidebarManager` passes that on. Day, Week, Month, 4-Day and custom weeks report one; a
Year grid would read a whole year for a glance at its shape, and Schedule's continuous feed belongs
to the sidebar. In Year and Schedule the sidebar still reads the month its own grid shows, because
that is what it draws.

The serialised range is what reaches the pane. `SidebarManager` starts at 30 days back and 90 days
ahead of today, and a view change replaces it with the month on screen, or with the range Google has
loaded in Schedule. It does not widen and keep: a window that once reached 2028 would otherwise keep
reaching it for the rest of the session, serialising years of events for a pane showing one month.
An event outside the range can be in the cache and still not appear.

Replacing the serialised range without reading the new one is how an agenda goes empty with its
events already cached. A view change has to set the serialised range and read the fetch range.

### Paging

Schedule's agenda loads in both directions. Reaching either end asks for 90 days past it, and the
request is dropped if the last one was less than 30 days away, so one scroll fires one request
rather than one per row. The main process reads 60 days either side of that date and widens the
serialised range to match.

In Schedule that widening stops at the days Google loaded. Its feed is one list it built and
scrolls through, so it cannot reach past either end, and widening beyond them would serialise days
the agenda can never show. The bound is cleared when the user leaves the view.

At the scroll ends only Schedule asks for another page. Month and Year are bounded, so reaching their
first or last row must not widen the range past the view. Year still reads around the topmost day as
it scrolls. The Month agenda asks for nothing because the month on screen was already read and covered
when the view changed, because that is the month the grid draws.

Two numbers are tied. A loaded day counts as stale after five minutes, the mains poll interval, so a
slower poll moves that threshold with it. The 30-day dedupe has to stay well under the distance
between two asks, or a real page is dropped as a repeat.

What the poll reads, what the cache keeps and when it is pruned are in
[`calendar-sync.md`](calendar-sync.md).
