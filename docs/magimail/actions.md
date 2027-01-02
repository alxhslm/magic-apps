# Acting on a message or thread

Magimail acts on Gmail by clicking Gmail's own controls in the account's live view; it renders no
action UI of its own. The main window toolbar, a notification's buttons, a menu bar popover row and
a `magimail://thread/<id>` link all end at the same click inside the page — or, for triage, at the
same `/sync/` write from the main process.

## Action set

Gmail's toolbar identifies its controls with an `act` attribute, verified against the live DOM:

| `act` | Control        |
| :---- | :------------- |
| 1     | Mark as read   |
| 2     | Mark as unread |
| 7     | Archive        |
| 8     | Move to Inbox  |
| 9     | Report spam    |
| 10    | Delete         |

Compose carries no `act` number; it is the `gh="cm"` control.

`apps/magimail/src/lib/dom-labels.json` maps Magimail's actions onto Gmail's controls: Archive (`act="7"`),
Delete (`act="10"`), Mark as read (`act="1"`), Mark as unread (`act="2"`), Compose (`gh="cm"`) and
the rest. Move to Inbox and Report spam are Gmail controls Magimail does not click.

Every action resolves through one of two bands, and the map records which. A strong hook is used
wherever Gmail left one — an `act` number, `gh`, a `name` — and a localised label only where it left
none. An action sets exactly one of `selectors` or `labels`, never both, so a hook miss is a miss
rather than a guess at a label; there is no comma-joined fallback left to resolve in _document
order_. The page-side resolver is `findAction`, carried by `DOM_DRIVE_PREAMBLE`, which returns the
element and the band that matched it; `validateDomActionMap` runs the map at load and throws on a
defect. The shape and rules are [`dom-labels.md`](../shared/dom-labels.md).

The thread toolbar carries no labels: no `aria-label` and no `data-tooltip` on the `act` element,
its ancestors or its descendants. The `act` number is the only thing that identifies a control
there, so every action the toolbar offers is a hook.

## Two dispatch functions

`triggerMailAction(action, accountId?)` clicks the control in the account's live view. It drives
Gmail's own toolbar, so it hits whatever is selected there. The main window toolbar uses it for
Archive, Delete, Compose and reply, because the selection on screen is exactly what those buttons
should act on. Reply, reply to all and forward are the map's label actions: Gmail renders each as a
`span[role="link"]` with no `aria-label`, no `data-tooltip` and no `act`, so a localised label is
its only handle. Each sets `order: 'last'`, because one set of controls renders per message and
replying means replying to the newest: a floating `aria-label="Reply"` button is laid out too, but
it precedes the per-message controls in document order, so the last laid-out match is the message's
own control.

`performThreadAction(accountId, threadId, action)` takes a thread id. If `action === 'open'`, it
raises the window, switches to the account, routes the view to the thread, and brings it into focus.
For triage actions (`archive`, `trash`, `markRead`, `markUnread`), it delegates to the account's
`MailboxSource`, whose `ThreadActionDriver` is the fallback stack (`createDefaultThreadActionDriver`):
the direct driver and the DOM driver, tried in order.

1. **Primary (`SyncThreadActionDriver`)**: Posts the mutation to Gmail's internal `/sync/u/<n>/i/s`
   from the main process. The mutation names the thread and every message in it, because Gmail
   applies a label change only to the messages it names, and the unread label can sit on any message
   of a thread. Those references come from the Inbox snapshot the ledger holds. A row the snapshot
   does not name falls back to references derived from the incoming id, which is right for a
   single-message thread. It needs no renderer: the partition's cookies authenticate the request and
   the headers Gmail's own `/sync/` traffic carried are replayed from `gmail-sync-state.ts`. The
   thread changes without routing the viewport or flashing the UI.
2. **Fallback (`DomThreadActionDriver`)**: If the direct write returns false or throws, it wakes the
   account's own view, routes it to the thread, clicks the control in the thread toolbar, and routes
   back to where it interrupted.

The direct write changes the server, but Gmail's own client never hears about it, so nothing in the
page has fetched the new state. When the account already has a view open, the driver presses Gmail's
toolbar refresh control (`div[act="20"]`) so the list re-renders without a reload. With no view there
is nothing to refresh: a sleeping account has released its renderer, so whatever wakes it fetches the
server's state.

When no control appears, the press is retried and then the view reloads, unless the page holds a
draft it would destroy; a held page stays stale until Gmail next polls.

`gmail-sync-state.ts` records the headers Gmail's own `/sync/` request carried. It watches
`session.webRequest.onBeforeSendHeaders`, not the request body, because `X-Framework-Xsrf-Token` rides
in the headers and `onBeforeRequest` never sees them. `Origin`, `Referer` and the `sec-fetch-*` family
are replayed verbatim, which is what makes a main-process fetch match the page's own. The capture is
keyed by partition, so it outlives the page. Measured on a live account: the XSRF token did not change
across a page reload, so it is scoped to the session rather than the page load.

A notification's buttons, a `magimail://thread/<id>` triage link and `tray.threadAction` all reach
the account's `MailboxSource`, which runs this driver stack. `THREAD_ACTIONS` names the set once for
all of them (open, archive, trash, mark read, mark unread),
and `TRIAGE_ACTIONS` is that set without open. Only open asks to look at something: it raises the
window and changes the account on screen, while triage must not — and does not need a renderer to not
do it.

## Where an action is triggered

### Main window toolbar

The `NSToolbar` buttons call `triggerMailAction`, so they act on the current selection. Archive,
Delete and Mark Read stay enabled on a list view because they act on a list selection too, while
Print and Share are disabled without an open message and the reply group is enabled from what the
open thread actually renders. The enablement rules are pure functions in `lib/toolbar-state.ts`;
`windows/toolbar-state.ts` reads which reply controls the open thread renders and writes the native
item states.

### A notification's action buttons

A banner carries three actions from Electron's `Notification`: Archive, Mark Read, and Delete. Delete
is not marked destructive, because Electron exposes no destructive option. Tapping the banner itself
opens the thread. The banner callback carries the account and message id, and main routes it through
the account's `MailboxSource`; for the tap that means building the window, because opening asks to look
at the message. A successful triage or open removes the thread's delivered banners. Copy Code and a
triage that failed leave the banner in place. See
[`notifications.md`](notifications.md#withdrawing-a-delivered-banner).

### A menu bar popover row

Right-clicking a row archives, trashes, marks read or marks unread without opening the thread, so the
three newsletters at the top of the list can be cleared from the popover. Left-click still opens, and
the menu leads with that. The row sends `tray.threadAction`.

### A `magimail://thread/<id>` link

`?action=` names what to do with the thread, defaulting to opening it. The same set a notification's
buttons offer is reachable without one, so a Focus Filter, a script or a Shortcut can triage a named
thread directly. The action is read before anything is built, because whether the link is triage
decides whether a window is needed at all.

### With no window open

Every one of the four arrives from outside the window, and the window may not exist: a banner outlives
the window that scheduled it, and closing the window really closes it (`accountsManager = null`)
rather than hiding it. Each entry point therefore serves itself instead of returning early on the
null; a press that silently did nothing is the same class of failure as an alert that never fires.

Triage is routed to the account's `HybridFeedSource` for a notification button, a
`magimail://thread/` triage link and `tray.threadAction`. Its driver tries the direct `/sync/` write
first, which needs no view, so a triage that lands costs one POST and nothing appears. A write the
direct driver cannot do, because the partition has no captured `/sync/` headers or Gmail refused the
mutation, wakes the account's view through the background-action host's `wakeForAction` and drives the
DOM while a window exists, so the page can be driven without being looked at. With no window there
is no view to wake, so the action fails rather than raising one; a view that never becomes ready
also fails the action rather than being raised.

Triage never raises one. `performThreadAction` raises the window itself for `open`, and everything
that asks to look at something — an open, an account row, a compose, a search, a triage link that
names no account to write against — goes through the window that resolves it and raises it directly.

A window Magimail builds hidden is told so through `handleWindowHidden`, so its account ages out like
any other; see
[`window-lifecycle.md`'s Account renderer lifetime](../shared/window-lifecycle.md#account-renderer-lifetime).

## Read state

Mark read clicks nothing in a thread. A thread offers no mark-as-read control, because opening the
thread is what marks it read; Gmail shows mark-as-**unread** (`act="2"`) instead. A `markRead` on a
thread therefore routes there and stops: the route itself is the action. Marking unread rides on the
same fact from the other side, since the route marks the thread read whether it was or not, and
clicking `act="2"` is what puts it back.

Read and unread are a single toggle in the message list. Gmail renders both controls and lays out
only the one the selection's state calls for, so `toggleReadState` clicks whichever is on screen. The
popover row's menu works the same way: Archive, then whichever of Mark as Read and Mark as Unread the
row is not already in, then Delete under a divider.

## Thread parsing

Gmail addresses a thread several ways, and the one you get depends on the route that opened it.
The same thread reads as any of:

- `#inbox/18fa24b91ac051`, a legacy hex id.
- `#inbox/FMfcgzGxT123456789`, an opaque id.
- `#inbox/thread-f:1876779786492597973`, Gmail's own permalink reference.
- `?view=pt&permthid=thread-f:1876779786492597973`, a print or popout view, with no hash.
- `#thread-f:1876779786492597973`, a copied permalink, where the reference is the whole hash.

`thread-url.ts` parses all of them. Every thread action asks it whether a thread is open: Copy
Link, Share Link, Print, Export as PDF, the reply controls and the toolbar state.

`isThreadUrl` answers whether a route names a thread, which is all the toolbar, the share picker and
the reply controls need. `extractThreadIdFromUrl` answers which id it names, which the calendar-source
resolver and an open need so they can route to it. The two share one id rule but cannot be one call:
a print view of a thread carries no id in its address, so the first says yes where the second returns
null. Both callers of the second handle that null, the resolver by falling back to reading the card.

Gmail spells a thread's permalink as `thread-f:<decimal>`. The number is the id and the letter is the
form: `f` for full, `a` for the account form Gmail uses for some ids (`thread-a:r-7561979775658404696`).
A message carries the same letter with `msg-` instead, `msg-f:` being one message in a thread. The
function returns the id with its tag, so a link naming a single message still names that message
rather than the thread around it.

Gmail creates calendar events of its own from messages it recognises, such as a flight or a booking
confirmation, and those events link back to the message. The link opens a card view holding that one
message rather than a Gmail page. The thread is not in the address, so it cannot be read from the URL:
the window loads the card, code is injected into it, and the id is read out of the card's markup from
there.

## Routing an account's view to a thread

`open` loads the thread URL directly for a fresh launch or a suspended account, and otherwise sets
`location.hash` and lets Gmail render. The thread actions and the verification-code lookup share the
navigation helpers, because both route the view and restore the previous hash.

### Navigating by hash

Gmail's live URL carries a query (`?pli=1`) that the thread URL does not, so `loadURL` differs from
the current document by more than its fragment and reloads the page, which tears down any open
compose. Assigning `location.hash` in an already-loaded page is always a same-document route, and
Gmail merges the two states itself: the hash becomes `#inbox/<thread>?compose=<draft>`, leaving a
docked compose or an inline reply untouched. Measured: text typed into either survives the route,
including inside Gmail's autosave debounce.

### Detecting arrival for DOM triage

Gmail's legacy hex thread id cannot confirm arrival. Gmail resolves the id and rewrites the
hash to its own canonical form (`#inbox/FMfcgz…`) about 100ms later, so the id asked for stops
appearing in the URL at precisely the moment the thread appears on screen; a gate waiting for that id
never fires, times out, skips the action, and leaves the thread it opened marked read.

The URL alone is no better: it reads as a thread route the instant the hash is assigned, while the
list is still on screen and the toolbar is still laid out, so a visible Archive button is no evidence
the right thread is up, and acting on button visibility alone archives or deletes whatever the view
was showing before.

Before a background route runs `routeToThread` on a woken view, the background-action host's `wakeForAction` waits for
Gmail's chrome (`[role="main"]` or `[gh="cm"]`). Arrival is a thread route plus a title that has
moved, checked against the `webContents` in the main process so it reuses `isThreadUrl` rather than
restating that pattern in injected script. `routeToThread` sets the hash and waits inside the page for
`document.title` to leave what it was. The thread id is deliberately not part of the test: the title
is re-baselined on each pass, so a render that lands somewhere other than a thread waits for the next
move and cannot spin. Once the URL names a thread, `routeToThread` waits for the thread's heading
(`h2[data-thread-perm-id]` or `[data-legacy-thread-id] h2`) or target id node to mount, so toolbar
clicks hit the thread rather than the list it replaced. A route that never lands performs no action
and restores the previous hash.

### Acting on an account that is not on screen

Hiding the window releases the account on screen too (see
[`window-lifecycle.md`'s Account renderer lifetime](../shared/window-lifecycle.md#account-renderer-lifetime)).
Without that, a toolbar button or a menu command after `inactiveAccountSuspendMinutes` of a hidden
window would drive a view that was never attached and never loaded a page.

Every background entry point that drives a view goes through the background-action host's `wakeForAction`. It gives the
pool Magimail's own sign-in page, waits for Gmail's chrome (`[role="main"]` or `[gh="cm"]`), and
re-arms the inactivity timer when the view is released. A `triggerMailAction`, a read toggle, a search focus, a compose pop-out and the verification-code
lookup wake that way. `reloadActiveViewOnResume` and a suspended `open`
skip the wait for Gmail, because they load a page rather than reuse one. An already-loaded `open`
switches the account on screen first, and waits for Gmail only if the view is not yet on
`mail.google.com`.

An open keeps its account active until it finishes, so the view is not suspended halfway through.
If another account is selected while an open is running, the switch waits for the open to finish
rather than detaching the view and losing the thread it was routing to. Opens run one at a time for
the same reason, and the last switch asked for during one runs when it ends. Removing the held account bypasses the hold and clears any switch waiting behind it, so the removal's fallback account lands instead of the removed one.

A successful open logs `Opened thread on <account> in <n> ms`, marked `(woken directly)` on a
suspended wake, `(cold launch)` when a cold-launch link loaded the thread URL into the first view,
or `(already on screen)` when it did not need to route. A one-shot `page-title-updated` observer
logs `Thread rendered on <account> in <n> ms` when Gmail updates the thread's title without
blocking the open. A dropped open keeps its own line, so a report carries both the elapsed time
and the reason.

Triage does not wake the account for the direct write. It needs no view, and the DOM fallback wakes one
inside the driver, so a triage the direct write lands never builds a renderer at all; one it cannot do
builds a background window, whose account ages out through `handleWindowHidden` like any other hidden
one.

Waking the renderer is not enough on its own. `updateLayout` sizes only the account on screen, so a
background account's view has no parent and a 0x0 viewport, and Gmail renders no thread toolbar into
nothing. For the length of the action `sizeForBackgroundAction` attaches the view at the bottom of the
stack, gives it the same rect as the account on screen and hides it with `setVisible(false)`, so it
lays out at the window's size without being drawn, then takes it out again. Placing it beside the
window instead does not work; bounds outside the parent are clipped back to nothing.

### A thread already on screen

If the active view is already displaying the notification's thread, `performThreadAction` runs the
toolbar click directly: it does not assign `location.hash` and does not restore the previous hash.
Opening or marking read an already-visible thread returns immediately.

Which thread is on screen cannot be read from the URL alone, for the id rewrite
[Detecting arrival for DOM triage](#detecting-arrival-for-dom-triage) covers. `isShowingThread`
therefore asks the document as well,
where the rendered thread still carries `data-legacy-thread-id` and `data-legacy-message-id`. The DOM
alone is not enough either, because a message listed in the inbox carries those same attributes on
its row; the DOM only counts when the view is on a thread route to begin with.

### Refusing to route over unsaved work

Both `assignThreadHash` (for `open`) and `routeToThread` verify that the
view is not holding unsaved work before mutating the hash. Each refuses to route if the URL is in
settings (`location.hash.startsWith('#settings')`), if a modal dialog is open (`[role="dialog"]`), or
if any input, textarea, or contenteditable element has focus or holds text.

Routing is refused whenever the view holds something a route would interrupt, and an open compose is
the common case rather than the exception, so a dropped press would make triage silently do nothing
whenever the user happens to be writing. `performThreadAction` queues the refused action instead,
retries every 5 seconds once the view is free, and gives up after 15 minutes. A verification-code
lookup cannot queue; it treats the refusal as an unreadable view and keeps the current result. Opening is deliberately not held: it asks to look at something now, and raising the
window five minutes later over whatever the user moved on to is worse than not moving at all.

The guard only applies to routing. An action on the thread already displayed clicks its toolbar
control directly, which navigates nowhere and so cannot disturb a compose; that is why archiving the
thread you are reading works while you are writing a reply to it.

### Confirming Gmail accepted the click

Restoring the previous hash immediately after clicking an action button aborts in-flight network
requests. `clickThreadControl` drives the toolbar via `@magic-apps/core`'s `DOM_DRIVE_PREAMBLE`:
`resolveOrdered` finds the candidate button, and `clickAndConfirm` dispatches input events and waits
for evidence that Gmail accepted the mutation (the button is removed or hidden, or the combined text
of live regions changes from its pre-click snapshot). Once confirmed, `waitUntil` requires DOM
mutations to quieten for 250 ms before restoring the route. Gmail never confirming is logged rather
than passed over, because a wait that stops waiting looks exactly like one that succeeded.

The text is compared against a snapshot rather than tested for presence. Gmail keeps its live regions
in the document permanently and the first of them is empty, so asking whether one exists, is laid out
or holds text answers yes on an idle page, before anything has been clicked.

`restorePreviousRoute` then checks whether the document is still on the thread routed for the action.
If the user clicked to another message or switched folders while the action was running, their active
route is preserved. It identifies the thread the same way `isShowingThread` does, by the hash or the
ids in the DOM; comparing hashes alone reads Gmail's own rewrite as the user having moved, and
abandons every restore.

### Serialising rapid actions

Quick successive clicks from Notification Center could race route changes against one another. An
action queue (`mailActionQueue`) drains actions in order with an inter-action tick, rather than
letting overlapping operations collide. The queue, the thread popout and the route hold that keeps a
thread open's account on screen all live in `windows/thread-actions.ts`, behind a single port to the
window that owns the pools.

## Popover triage feedback

Unlike every other row action, triage does not dismiss the popover. Triage comes in runs, and closing
after each action would mean reopening it to reach the next row.

`TrayModel.apply` marks the row read in the addon's own row state as the action is sent, rather than
waiting for the poll that will confirm it. A poll is far enough away that a row left unread reads as
the click having missed. An archived or trashed row stays in the list as read rather than
disappearing, matching how the ledger treats a reduced thread; the list does not reshuffle under the
pointer mid-triage. See [`unread-counts.md`](unread-counts.md#local-actions-and-grace).

The count follows on its own. Acting on the thread routes the account's live view to it, and the
status item counts on the same terms as the account switcher: both read the account's ledger, so a
background account and a thread marked read in the main window count the same way. See
[`unread-counts.md`](unread-counts.md). `tray.threadAction` still nudges that account's poller once
the action has run, for the categories Gmail is not showing: the sidebar can only report the rows it
renders.

`apply` records the state as well as showing it, and `setMessages` re-applies the record over every
list that arrives:

```mermaid
sequenceDiagram
    participant P as Popover
    participant E as Electron
    participant G as Gmail
    P->>P: apply(markRead), row greys out
    P->>E: tray.threadAction
    E->>G: route the view to the thread
    G-->>E: DOM unread count drops
    E->>P: tray.update (new count)
    P->>E: tray.getMessages
    E-->>P: tray.messages (from the ledger, with the local triage applied)
```

Acting on a thread moves an unread count, a changed count pushes fresh tray data, and
`MenuBarController.updateData` answers that by asking for messages again while the popover is open.
Electron serves that from the account's `UnreadLedger` when the popover asks. The ledger keeps the
optimistic triage state over its rows until a source fresh enough to include the action confirms or
contradicts it. The row therefore reads the way the user acted on it, not the way a lagging source
still reports it.

A record settles as soon as the incoming list says the same thing: a thread marked read is settled once it
drops out, one marked unread once it is listed again. Anything still waiting after
`TrayModel.localStateGrace`, 30 seconds, is dropped anyway, so an action Gmail never applied stops
claiming to have worked.
