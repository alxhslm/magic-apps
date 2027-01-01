# Acting on an event, an invitation or a task

Magical acts on Google Calendar by driving Calendar's own controls in the account's live view, and it
renders no action UI of its own. Joining a call, answering an invitation, revealing an event, ticking
a task off, quick-adding an event and raising the window each start on a surface the native dylib
draws and end in one method in the main process. The invitation pile is [`rsvp.md`](rsvp.md), resolving a join
URL and opening it is [`conference-links.md`](conference-links.md), and a tick's journey through
Google Tasks is [`google-tasks.md`](google-tasks.md).

## Action set

| Action                    | What it does                                               | Lands in                               |
| :------------------------ | :--------------------------------------------------------- | :------------------------------------- |
| Join a conference link    | Opens the meeting in its desktop client or the browser     | `CalendarService.joinCall`             |
| Answer an invitation      | Accepts, tentatively accepts or declines                   | `CalendarService.deliverRsvp`          |
| Reveal an event           | Routes its account's view to the event and opens its panel | `AccountsManager.revealEvent`          |
| Delete an event           | Deletes it through Calendar's own controls                 | `CalendarService.deleteEvent`          |
| Complete or reopen a task | Ticks a task off, or back open, in Google Tasks            | `CalendarService.setTaskCompleted`     |
| Share an event            | Copies or shares the link of the event on screen           | `AccountsManager.shareSelectedEvent`   |
| Quick add                 | Opens the Quick Add HUD                                    | `MenuBarManager`'s `tray.openQuickAdd` |
| Open                      | Raises the main window, creating it if the app has none    | `MenuBarManager`'s `tray.openApp`      |

## How an action travels

Three routes reach the main process. The tray callbacks carry every press made on a surface the addon
draws, in the app process; a notification action and a `magical://` link arrive from outside it.

```mermaid
flowchart LR
  Surfaces["Popover, agenda card,<br/>status item menu"] -->|"tray.joinCall, tray.rsvp, …"| Manager["MenuBarManager.handleEvent"]
  Banner["Notification banner"] -->|action callback| Service["CalendarService"]
  Link["magical:// link"] -->|openDeepLink| Service
  Manager --> Service
```

### Tray events

The status item, its popover and its right-click menu are drawn by the native dylib inside the
Electron main process, so every press they make is a callback from the addon rather than a message
over a pipe. `MenuBarManager.handleEvent` receives the method and params.

| Method                                                                                                                                                                                                                                       | Direction                                                                                                                           | Payload                             | Description                                                                                                                                                                    |
| :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{ accounts?, activeAccountId?, calendars?, events?, isCalendarCollapsed?, hiddenCalendars?, hiddenCalendarsRevision?, isOffline?, lastSyncedAt?, menuBarDisplayMode?, showMenuBarAccountColor?, showCompletedTasks?, showDeclinedEvents? }` | The tray state. Every key is optional: a filter toggle sends only the filter fields, and the full payload follows on the next poll. |
| `tray.openApp`                                                                                                                                                                                                                               | Tray → Main                                                                                                                         | None                                | Raises the main window, creating it if the app has none.                                                                                                                       |
| `tray.search`                                                                                                                                                                                                                                | Tray → Main                                                                                                                         | `{ query, accountId? }`             | Runs a search in the chosen account and raises the main window; see [`menu-bar.md`'s Search field](menu-bar.md#search-field).                                                  |
| `tray.showAccount`                                                                                                                                                                                                                           | Tray → Main                                                                                                                         | `{ accountId }`                     | Switches to an account and raises the window.                                                                                                                                  |
| `tray.openQuickAdd`                                                                                                                                                                                                                          | Tray → Main                                                                                                                         | `{ accountId? }`                    | Opens the Quick Add HUD.                                                                                                                                                       |
| `tray.openSettings`                                                                                                                                                                                                                          | Tray → Main                                                                                                                         | None                                | Asks for the settings window, which comes back as a `settingsShow` push; see [`menu-bar.md`'s Header](menu-bar.md#header).                                                     |
| `tray.quit`                                                                                                                                                                                                                                  | Tray → Main                                                                                                                         | None                                | Quits Magical.                                                                                                                                                                 |
| `tray.joinCall`                                                                                                                                                                                                                              | Tray → Main                                                                                                                         | `{ url, accountId }`                | Opens a conference link in the Zoom or Teams desktop client; see [`conference-links.md`'s Opening in the browser instead](conference-links.md#opening-in-the-browser-instead). |
| `tray.focusEvent`                                                                                                                                                                                                                            | Tray → Main                                                                                                                         | `{ accountId, eventId }`            | Reveals the event in its account's view; see [Revealing an event](#revealing-an-event).                                                                                        |
| `tray.rsvp`                                                                                                                                                                                                                                  | Tray → Main                                                                                                                         | `{ accountId, eventId, response }`  | Answers an invitation. `response` is `yes`, `no` or `maybe`.                                                                                                                   |
| `tray.deleteEvent`                                                                                                                                                                                                                           | Tray → Main                                                                                                                         | `{ accountId, eventId }`            | Deletes the event through Calendar's own controls.                                                                                                                             |
| `tray.setTaskCompleted`                                                                                                                                                                                                                      | Tray → Main                                                                                                                         | `{ accountId, eventId, completed }` | Ticks a task off, or back open, through the button in its own panel; see [`google-tasks.md`](google-tasks.md).                                                                 |
| `tray.ensureRange`                                                                                                                                                                                                                           | Tray → Main                                                                                                                         | `{ targetDateMs }`                  | Fetches the part of ±60 days around a scrolled-to date the poll misses, once.                                                                                                  |
| `tray.setCalendarCollapsed`                                                                                                                                                                                                                  | Tray → Main                                                                                                                         | `{ isCollapsed }`                   | Persists whether the mini-month grid is open.                                                                                                                                  |
| `tray.setShowCompletedTasks`                                                                                                                                                                                                                 | Tray → Main                                                                                                                         | `{ showCompletedTasks }`            | Persists whether completed tasks are visible.                                                                                                                                  |
| `tray.setShowDeclinedEvents`                                                                                                                                                                                                                 | Tray → Main                                                                                                                         | `{ showDeclinedEvents }`            | Persists whether declined events are visible.                                                                                                                                  |
| `tray.setHiddenCalendars`                                                                                                                                                                                                                    | Tray → Main                                                                                                                         | `{ hiddenCalendars }`               | Persists which calendars the filter has hidden.                                                                                                                                |
| `tray.popoverOpened`                                                                                                                                                                                                                         | Tray → Main                                                                                                                         | None                                | Re-polls if the cache is stale, so opening the popover never shows yesterday.                                                                                                  |
| `tray.refresh`                                                                                                                                                                                                                               | Tray → Main                                                                                                                         | None                                | Polls straight away.                                                                                                                                                           |

`MenuBarManager.handleEvent` dispatches each method and returns `false` for one it does not
recognise, so a tray new enough to raise something this build does not know cannot fail silently.

### Notification banner

Main posts every banner, and what the user presses comes back to `notification-manager.ts`.
`action` is one of `open`, `join`, `snooze`, `rsvp:yes`, `rsvp:maybe` or `rsvp:no`, and the callback
carries the alert's `key`, the `accountId`, the `eventId`, the event's `deepLink` and, when there is
one, its `conferenceUrl`.

`CalendarService.onAlertAction` routes each one to the same method the tray RPC reaches:

- `join` calls `joinCall` with the `conferenceUrl` and the `accountId`.
- `snooze` re-arms the alert from the fired record, through `AlertScheduler.snooze(key, 5)`.
- `rsvp:yes`, `rsvp:maybe` and `rsvp:no` answer through `sendRsvp`, which is keyed by the invitation.
- `open`, and anything unrecognised, calls `openDeepLink` with the event's `deepLink`, which is a
  reveal.

When `snooze` or `open` is pressed, the banner is removed and the action runs. When `join` is
pressed, the banner stays. An invitation's banner is removed only when its answer succeeds. See
[`notifications.md`'s Withdrawing a banner](notifications.md#withdrawing-a-banner) for the full list.

The categories and the actions on them are in [`notifications.md`](notifications.md).

### `magical://` links

A link reaches the same methods a banner and a popover row use, so a Focus Filter, a script or a
Shortcut can act on a named event without one. Clicking an event in the popover is the other producer:
it builds the event's link and hands it to `CalendarService.openDeepLink`.

`event-links.ts` builds the event forms (`magical://event` and fallback `magical://date`), while `main.ts`
dispatches search (`magical://search`) and widget shortcuts (`magical://create`, `magical://open`).
The full route taxonomy, parameters and cold-launch queueing are documented in [`deep-links.md`](deep-links.md).

`action` names what to do with the event, and defaults to `reveal`. An event link also takes `yes`,
`no`, `maybe` and `delete`, the buttons a meeting banner carries; a date link takes only `reveal`.
Answering and deleting bring `openDeepLink` to `actOnLinkedEvent`, which finds the cached event by
`eid` and runs it through `answerRsvp` or `deleteEvent`. An event outside the polled window drives
the view directly instead. A link whose `eid` cannot be resolved still opens Magical on the right day
through `resolveToCalendarUrl`.

A closed window is built for a link, on the account the link names. Only a link that reveals or
navigates brings it forward.

## Video calls

A right-click or control-click on the status item opens a native `NSMenu` in the app process, not the
popover. The first item is a bold **Join “…”** naming the next meeting when `nextEvent(within: nil)`
has a conference link, with its countdown and times beneath it as a disabled item. Then **Open
Calendar**, **New Event**, **Refresh Calendars**, **Show Completed Tasks** and **Show Declined Events**, and after a separator
**Preferences…** and **Quit Magical**. Each sends the same message the popover's own control does:
`tray.joinCall`, `tray.openApp`, `tray.openQuickAdd`, `tray.refresh`, `tray.setShowCompletedTasks`, `tray.setShowDeclinedEvents`,
`tray.openSettings` and `tray.quit`.

The menu is handed to the `NSStatusItem` and shown with `button.performClick(nil)`, rather than popped
up at a point, which is what gets the button's own highlight and the menu bar's placement.
`performClick` blocks until tracking ends, so clearing `item.menu` on the line after restores the
left-click action.

Every join goes through `CalendarService.joinCall`, so `alwaysJoinInBrowser` is honoured wherever the
press came from; [`conference-links.md`](conference-links.md) owns the resolution and the native
scheme.

## Answering an invitation

Answering goes through `CalendarActionDriver`, which tries Google's internal `sync.sync` write
first and falls back to driving Google's own controls in the account's view. `CalendarService.deliverRsvp`
resolves the invitation to an `eid` and `AccountsManager.performRsvp` routes it through the driver.

Driving the page is `DomCalendarActionDriver` (`calendar-actions/dom-driver.ts`), which holds every
page interaction — the toolbar controls, the event chip, the RSVP, delete and complete controls, the
recurring-event modal and the reveal. What it cannot own is the lifetime of the view it drives, so
`BackgroundActionHost` in the window answers the host interface for it: whether the account is signed
in, which account is on screen, the mode its view was last in, the lock that keeps two actions off one
page, and waking a suspended account and putting it back afterwards. The host's `wake`, on-screen
dance, action lock, resume URL policy and `waitForPage` are what every page action rides on, and the
manager delegates to it for the account view lifetimes it still owns.

### Writing directly

`SyncCalendarActionDriver` posts to the same `POST /calendar/u/<i>/sync.sync` the page uses for
delta reads; a read and a write differ only in the change slot.

A write needs the sync state the account's own view is holding, so `calendar-sync-state.ts` records
the latest `sync.sync` request that view made and the driver reuses its envelope, swapping only the
token and the change list. The token advances with every sync, so the driver posts a read first and
writes the change against the token that read returned.

Each change names one calendar and one event. A delete marks the event deleted; an RSVP sets the
attendee's response with the occurrence's own times and zone, and is addressed to the occurrence
rather than to the series, which is what makes it "this event". `tests/main/calendar-actions/calendar-sync-write.test.ts`
pins both shapes.

Google's eid for the **primary** calendar is a short form (`user@m`); the id the endpoint accepts is
the account's own address, so the driver substitutes it. A secondary calendar's eid is already full.

A **task** is not a calendar change at all. Its completion, reopening and deletion go to Google Tasks'
own `TasksApiService/Sync` over the same authenticated RPC the read uses, carrying a mutation against
the task rather than the event; [`google-tasks.md`](google-tasks.md#writing-a-task) has the mechanism.
That write needs the Tasks id rather than the Calendar event id the eid carries, so it is resolved
from a Tasks sync read first — the same read-then-write shape a calendar change uses for its token,
which is why the two sit in one driver.

The write answers `200` with a `syncaction.sr` envelope whether or not it did anything, so a 200 is
not proof; the actions were verified by reading the event back through the Calendar API. Anything the
driver cannot do — no captured state yet, no end time or zone to build the RSVP block, a rejected
request — returns `failed`, and the fallback driver drives the view instead.

### Entry points

The surfaces know different things. A banner and the toolbar dropdown hold the invitation's key and
come through `sendRsvp`; the menu bar popover knows only an account and an event and comes through
`answerRsvp`, which derives the key from the cached event. The key is derived rather than looked up in
the pile, so an invitation the poller has never reported is still answered. Both entry points land in
`deliverRsvp`.

### A recurring invitation asks first

A recurring invitation is not answered by the control itself. Calendar raises an "RSVP to recurring
event" modal, offering the occurrence and the series, and that modal's OK is what sends the change; a
click on the control alone sends nothing and leaves the page looking as though it had.

`confirmScopeDialog` answers it, and takes the occurrence: it is the narrower of the two and the one a
banner's button promises. The dialog opens on whichever option was answered last, so the occurrence is
selected rather than assumed. The modal's absence is what tells a one-off event from a recurring one,
so the wait is sized to the modal appearing rather than to the action.

Deleting one occurrence of a recurring event raises the same modal, and both paths reach the one
method. So does the read of the live region and the detail panel that the confirmation is measured
against, which has to happen before the click: read afterwards, the panel has already gone and the
region has already spoken, and there is nothing left for a change to differ from.

### Outcomes

`performRsvp` returns one of three outcomes.

- **`ok`**: the watcher resolves the key and the Dock badge drops straight away, rather than waiting
  for the next poll.
- **`busy`**: the user is mid-edit, and answering would navigate out from under them. The intent is
  queued and retried every `HELD_RETRY_MS` (5 seconds), expiring after `HELD_EXPIRY_MS` (15 minutes).
- **`failed`**: the event opens in front of the user rather than the response being dropped silently.

An invitation with no resolvable `eid` cannot be addressed at all, so it opens the event instead of
pretending the answer was sent.

### Holding an action until the editor closes

Answering and deleting both refuse to run while the user is on the editor route, under the discard
alert, or in a dialog holding a field they can type into, and both are then queued on one clock.
Revealing is not held, because it asks to look at something now and arriving late is worse than not
arriving.

An event's own detail popup does not count as mid-edit. It is a `[role="dialog"]` like the
quick-create overlay, and reveal opens one deliberately. What separates the two is whether the dialog
holds an editable field, measured on a live account: the detail popup for an event and for a task
hold none, quick-create holds nine. `data-chips-dialog` is not the discriminator it appears to be,
because Calendar puts it on quick-create too. The full editor is caught by the route instead.

### Waking a sleeping account

When the main window is hidden, or an account's view has been released for inactivity, an action
that needs that account's page can arrive with no renderer behind it. The background-action host's
`wake` brings the page up: `performRsvp`, `deleteEvent` and `setTaskCompleted` share that contract, and
`triggerCalendarAction`, `openInAccount` and a system resume's `reloadActive` wake the same way.
Magical gives the wake the account's sign-in URL and a readiness check that a rendered chip or grid has
appeared; the renderer pool supplies the rest (see
[`../shared/window-lifecycle.md`'s Waking a suspended account for an action](../shared/window-lifecycle.md#waking-a-suspended-account-for-an-action)).

The sync API is the normal path and never touches the window, so this fallback is rare. The DOM
driver asks its host for `withAccountOnScreen` around RSVP, delete and task completion: the host
switches to the target, shows a hidden window without focus, and restores the previous account and
window state on release. The hide it restores is logged with `reason=panel-action`, which keeps the
display-change recovery from undoing it. Calendar animates the event panel in, and a hidden page
runs no animation frames, so a background view's panel never finishes opening. One window has one
account on screen, so the switch is serialised across accounts.

An action that does not need the event panel, such as the toolbar's New Event or New Task, still
attaches the view for the length of the action. A background account is not sized by `updateLayout`, so
`attachForBackgroundAction` gives it the account on screen's bounds at the bottom of the stack and
keeps it hidden, so it lays out at the window's size without being drawn. If the event chip is
already rendered in the current view (`hasEventChip`), `performRsvp` skips routing and clicks the
chip in place.

Creating an event reports a failure when the Create control is not found, rather than falling back to
loading `/r/eventedit`: a fallback navigation reports success on a view that never attached, so
nothing opens and nothing says so.

### Routing to the event

`routeTo` pushes state and waits until the DOM is still. It calls `history.pushState` and dispatches a
`popstate` event, which Calendar's router answers without a page load. Returning as soon as the state
is pushed loses clicks: Calendar keeps the outgoing view's nodes for about 270 ms, so a chip found in
that window belongs to the render being torn down, and clicking it does nothing. `routeTo` waits with a
`MutationObserver` until nothing has changed for 250 ms. A route that never renders is reported as
failed rather than clicked into.

The path is `/calendar/u/<n>/r/<mode>/<y>/<m>/<d>`, and the mode is reused from what the view already
shows, so a link moves the user in time rather than out of their view. `pathForDate` reads the mode
from the current path, or from `data-viewkey` when the path names none, which is how an account woken
by a link resumes (`/calendar/u/<n>/r`). A path that names no mode still falls back to a day. Year and
schedule render no `data-eventid` chips at all, so they are answered by loading the eid instead; see
[Revealing an event](#revealing-an-event).

Full-screen Tasks draws no chip either, and no RSVP, delete or complete control. Reveal, RSVP, delete,
complete and the toolbar's New Event therefore read the route first and leave `/r/tasks` for the
calendar root (`leaveTasksIfNeeded`) before any of this routing runs. The grid's own default view is
read from the root, so the user lands in the week or month they work in, and a reveal then routes on
to the event's day. **New Task is the exception**: it writes where the user is, using the Create
menu's Task item on the grid or the Tasks page's own "Add a task" entry, so it never routes.
`< Today >` and Search are dimmed in Tasks mode for the same reason the others route out: neither has
anything to act on there.

Measured against a live Calendar, a route redraws in bursts ending at 262 ms (week to day), 254 ms
(day to day) and 488 ms (month to day), with the longest gap inside one transition at 190 ms; an idle
page mutates not at all.

### Driving Calendar's controls

Synthetic clicks without feedback risk racing route restoration while network requests are in flight.
Shared driving primitives live in `@magic-apps/core` through `DOM_DRIVE_PREAMBLE`: `resolveOrdered`,
`waitUntil`, `clickAndConfirm` and `findAction`, which resolves a named action from the locale map
(see [`../shared/dom-labels.md`](../shared/dom-labels.md)). `triggerCalendarAction` drives Create, the Event and Task menu items, Search, Today, the day arrows,
Back and the event-dialog Close through map actions, so no control is found by an English label or
text. `triggerNewTask` reuses the same map for the Tasks page's "Add a task" entry, which is a
localised label action. `clickRsvpControl` finds the response button through
the map's `rsvpYes` / `rsvpNo` / `rsvpMaybe` actions, clicks it as an element, and confirms
through `waitUntil`: the response controls disappear, `aria-checked` or `aria-selected` reports the
state, live regions differ from their pre-click state, or the detail panel closes after being open.
Delete and complete routes follow the same pattern. For recurring events and recurring tasks, any
resulting scope dialog ("This event" / "This task") is confirmed by explicitly selecting the first
radio option (the single instance) before submitting OK.

Every control is clicked as an element. `clickElement` waits for the selector and calls
`node.click()`, and `clickEventChip` does the same for the `role="button"` inside a chip. An
element click cannot land on a different control, needs no point on screen, and works in a view
that is not on screen. Calendar acts on them: the click that opened a detail panel in a live test
reported `isTrusted === false`. The effect check after each click is still the only proof Calendar
acted, because an element click also fires when an overlay covers the control. No control is known
to need a coordinate click; one that is measured to ignore a synthetic click keeps its
`sendInputEvent` click with the measurement written beside it. Measured on an installed build with
`--force-dom-actions`: Delete, RSVP Yes, RSVP No and task complete each confirmed after
`node.click()`, in 251 ms, 252 ms, 254 ms and 683 ms. `chipSelector` covers the id forms a chip
carries, including the `ttb_` prefix a task adds and the working-location form.

An event's own detail panel carries its id too, so the panel answers a chip lookup as well as the chip
does. An event whose panel is already open is therefore acted on through that panel: its controls
are already the ones the action is about to look for, and it covers the chip underneath. `openPanelFor`
is that decision, and the delete, RSVP and task paths all reach the page through it.

Both confirmation checks are compared against what was true before the click. Calendar parks the text
`Loading...` in its first `[role="status"]` and leaves it there, so asking whether a status region
holds text answers yes on an idle page; and asking whether no dialog is open answers yes wherever no
panel was open to begin with.

## Sharing an event

The toolbar's Share item and File > Share act on the event on screen, which is a detail panel open in
the grid or the account's view on the full-screen `/r/eventedit/<eid>` route. They dim rather than
disappear elsewhere, so the menu's shape does not move as the user navigates. Copy App Link dims on
its own, because an event the cache cannot place has no date for the link to carry, and a link
without one is refused on arrival. The links each item hands out are in
[`deep-links.md`](deep-links.md#sharing-an-event).

`event-panel.ts` decides what the page is showing, and `calendar-preload.ts` reports it over
`GCAL_EVENT_SELECTION_CHANNEL`, sending the null when the panel closes. Calendar draws two dialogs
carrying a `data-eventid`, and only one is the event on screen: a **detail panel** is the event it
names, while the **editor** is a form whose id names a draft, which for a new event has never been
saved. A dialog is a panel when it holds no field to type into. The editor route needs no message
from the page because it names its event in the URL, which `updateViewMode` reads.

The id is resolved through the cached events (`shareableEid`) rather than used as the page drew it: a
panel is named by the chip it was opened from, and an occurrence this app expanded from a series
schedule inherits the series instance's own eid, so sharing the drawn id would send the recipient to
another week of the series. A working location's chip holds no eid at all, and one is rebuilt from its
composite.

Nothing is filtered by kind. Google's `/calendar/event?eid=` opens a task, a working location, focus
time and a birthday as it opens an appointment, so the only things that stop a share are what is on
screen: the calendar grid has no entry, the Tasks tab draws no grid, and the editor's dialog is a form
for a draft that may never be saved. Sharing is not `isEditableEid`'s question, which is why a
read-only calendar's event can still be shared.

The picker reads its items synchronously, so the URL is pushed with `setNativeToolbarShareUrl` as the
selection changes rather than resolved on click.

## Editing an event in its own window

Command-clicking an event panel's edit control opens Google's editor in a window instead of in the
account's view. `calendar-preload.ts` catches the click in the capture phase and sends the panel's own
`data-eventid` to the main process, which opens `event-edit-window.ts`: a window on the account's session
partition, with no preload, loading `/calendar/u/<n>/r/eventedit/<eid>`.

The editor is a full-page route rather than a popover, so it fills the window: there is no control to
inject and no layout to maintain. Editing happens in a window so an open editor never takes the account's
view, which every reveal needs.

The transparency that lets the calendar views show the window's vibrancy includes a rule for the Tasks
route, which clears every ancestor of a tab panel. The editor's form and guests cards hold the Event
details tabs, so that rule reached them too and cleared their backgrounds, leaving the form pasted onto the
desktop. It now skips the editor while the editor is open. The page behind the editor stays transparent, so
the window does not turn opaque on the way in and out of the grid.

The window that hosts the editor alone paints Google's own surface, because it has no vibrancy behind it to
show. Both windows inject the same `EDITOR_CSS` for the header, which pulls the icon cluster up against
Save where Google's `space-between` layout leaves about 270px of dead air at a full-width window. The
window adds what only it needs: the surface, and hiding the app launcher and the companion rail, which the
account's view hides through the app's stylesheet and its settings. Its floor width is 1040, because the
editor lays itself out at about 1035 and clips below that.

Cancel, Save and the editor's ✕ end the editor without closing the window, so the window watches the
editor's title field and closes when it goes. That is a script rather than a navigation handler because the
editor also closes without changing the route. Two details are deliberate: the wait for the field is
bounded, so an id Google no longer resolves closes the window instead of leaving it polling, and the field's
absence is re-checked after a delay, so a redraw that drops it for a moment cannot discard a draft.

The window follows the system theme, and an external link in the editor opens in the browser on the
account's own profile rather than in the window. Two windows are never opened for the same event: the second
request focuses the first. An id the editor refuses, a task's or a working location's, is not opened at all.

Command-clicking **Create** opens the same window for a new event, skipping the menu that control raises:
the menu exists to choose between an event and a task, and the gesture asks for the window. The edit
control has no id, so it is found through `dom-labels.json` as `editEvent`. That entry carries English
labels only, so the modifier works on an English Calendar UI and not yet on others. Create has no label
at all, so it is matched through the `create` hook the app already drives it by, inside the drawer that
scopes it.

**Edit in New Window** is also on the context menu of an event in the companion sidebar and in the menu
bar popover, beside **Open in Magical**. A plain click on either surface still reveals the event in the
account's own view.

The window is titled after what it holds, in the shape Gmail's compose window uses: the event's name, the
account's address, then Google Calendar. A new event has no name yet, so it reads **Create event** until one
is typed. The name comes from the editor's own title field and is re-read on every keystroke, so renaming
the event renames the window.

A save in the window does not refresh the account's view: the poll picks the change up on its next pass,
the same way a change made on another device arrives.

## Serialising actions per account

The background-action host's `withActionLock` queues background actions (`performRsvp`, `deleteEvent`, `completeTask`) per
account id, so concurrent responses or deep links on the same account run in order rather than
interleaving view attachment and route restoration. Route restoration only restores the previous path
if the view still displays the path it routed to, so a user who navigated away in the meantime keeps
their new location.

## Revealing an event

A reveal puts the event in front of the user inside its account's view. `tray.focusEvent` builds the
event's `magical://` link and hands it to `CalendarService.openDeepLink`, which routes to
`AccountsManager.revealEvent`. The account is switched and the window raised before revealing, because a
background view is not laid out at the size its own rects describe, and a suspended view resumes straight
to the event's date URL rather than reloading its old route first. `revealEvent` preserves the view mode,
routes the document with `pushState` and clicks the event's chip, so the detail panel opens over the view
the user already works in. A reveal never loads the editor's own URL into the view; when the view cannot
be moved, the editor opens in a window of its own.

Year and schedule are answered differently: neither draws event chips, so `revealEvent` loads
`/r/<mode>?eid=<eid>` instead of routing. Calendar reads that eid while the document boots, opens the
panel from it and drops it from the URL, and a `pushState` carrying the same eid opens nothing. The load
costs about a second against a hundred milliseconds for a route and a click, which is why only these two
views pay it. Year keeps its mode, because year is a grid mode. Schedule is not, so the view comes back
in whichever grid mode the account last used.

The outcome says how far the reveal got:

| Outcome    | Meaning                                                                           |
| :--------- | :-------------------------------------------------------------------------------- |
| `revealed` | the panel opened                                                                  |
| `popped`   | the view held unsaved work, so the editor opened in a window of its own           |
| `routed`   | the view is on the event's day and no panel opened                                |
| `failed`   | no view, no grid, a route that never rendered, or an eid that resolves to nothing |

A draft cannot be moved: Calendar will not leave an editor, and a load returns to it with the draft
intact. The reveal therefore opens the event in a window of its own and reports `popped`, which leaves the
draft alone and still shows the event. A link to the event already open in the editor reports `popped` too,
and the second request focuses the window that is already open rather than opening another.

An event with no `at` names the event but not where it sits, so `openDeepLink` asks the event cache;
without that the link would drop the user on today.

`tray.openApp` shows and focuses the main window, creating it if the app has none. `tray.focusEvent`
raises it as well and adds `app.focus({ steal: true })`, because `show()` and `focus()` alone order
windows within Magical without taking focus from the app that has it.

## Reconciling the event cache

A triage action changes the app's own copies before the next poll arrives, and the surfaces that
count or draw from them have to agree at once.

- **An answer drops the invitation, not the event.** On success `deliverRsvp` calls `invites.resolve`
  and `publishPending`, so the Dock badge and the dropdown reflect the answer straight away. The event
  cache still reports `needsAction` until the next read; see [`rsvp.md`](rsvp.md).
- **A tick is written into the event, then corrected.** `setTaskCompleted` sets `isCompleted` and
  `completedAt` on the cached event, persists `event-cache.json` and pushes an update, without
  removing the event the way a delete does. The Tasks poller corrects the write on the next sync that
  names the task; `COMPLETION_GRACE_MS` (30 seconds) keeps a sync that disagrees from overruling the
  write before Google has recorded it. See [`google-tasks.md`](google-tasks.md).
- **A change made in the account's view triggers a poll.** `observeSyncState` asks for an immediate
  poll once the view's own write to Calendar or Tasks completes, so an edit or a tick made in Google's
  UI lands in seconds rather than at the next five-minute poll. Only a request the view made counts as
  a mutation; the app's own reads are excluded, which is what stops the poll that makes a read from
  being triggered by it.
- **A delete takes the event out at once.** The cached list is rewritten as the press is made, so the
  popover redraws without it rather than one poll later.
- **A held action runs once the editor closes.** When an account is mid-edit, `deliverRsvp`,
  `deleteEvent` and `setTaskCompleted` report `busy` and the intent is queued, retried every
  `HELD_RETRY_MS` and expiring after `HELD_EXPIRY_MS`. Giving up on a held delete polls, which puts
  the event back, because taking it out of the popover was the press's immediate effect.
