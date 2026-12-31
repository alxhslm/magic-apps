# Menu bar status item and popover

The popover's rows can open a thread or act on it; the actions themselves, and how they reach Gmail,
are in [`actions.md`](actions.md). The shared item and popover mechanism is in
[`../shared/menu-bar.md`](../shared/menu-bar.md).

## Process boundary and IPC

The status item and popover are drawn by `libMagimailNative.dylib` inside the Electron main process,
through the addon's `trayCreate`, `trayUpdate`, `trayMessages` and `trayVerificationCode`. macOS
files a status item under the process that creates it, and menu bar managers conceal by bundle
identifier, so an item owned by a second process is invisible to them.

```mermaid
flowchart TD
    subgraph Electron["Electron main process"]
        Poller["Mailbox poller (ses.fetch)"]
        Store["Account store (accounts.json)"]
        Manager["menubar-manager.ts"]
        Addon["magimail_addon.node → MenuBarController"]
        Popover["NSPopover (AppKit / SwiftUI)"]
        Model["TrayModel (persistent feed cache)"]
    end

    Poller --> Manager
    Store --> Manager
    Manager -->|trayUpdate| Addon
    Addon --> Model
    Model --> Popover
    Popover -->|"tray.showThread / tray.threadAction / tray.compose / tray.search"| Manager
```

`MenuBarManager` in `menubar-manager.ts` holds the status item, and its `updateTrayData` and
`updateVerificationCode` deduplicate by serialised payload, so consecutive identical pushes are
dropped rather than re-sent on unchanged polls. A push cannot fail: the item is in the same process,
so there is nothing to retry.

| Method                 | Direction    | Payload                                                          | Action performed                                                                         |
| :--------------------- | :----------- | :--------------------------------------------------------------- | :--------------------------------------------------------------------------------------- |
| `trayUpdate`           | Main → Addon | `{ accounts: Account[], threads: Thread[], totalUnread: int }`   | Updates `TrayModel`, refreshes status item title/unread dot, updates the popover view.   |
| `tray.showThread`      | Addon → Main | `{ threadId: string, accountId: string }`                        | Switches the main window to the account's partition and navigates to the thread.         |
| `tray.threadAction`    | Addon → Main | `{ threadId: string, accountId: string, action: string }`        | Archives, trashes, marks read or marks unread that one thread, leaving the window alone. |
| `tray.compose`         | Addon → Main | `{ accountId?: string }`                                         | Opens compose in the named account, or shows the account picker if unspecified.          |
| `tray.search`          | Addon → Main | `{ query: string, accountId?: string }`                          | Switches to and wakes the named account, then loads the search in its Gmail view.        |
| `trayVerificationCode` | Main → Addon | `{ code: string, service?: string, subject: string, … } \| null` | Sets or clears the verification code shown in the popover's hero band.                   |
| `tray.popoverOpened`   | Addon → Main | None                                                             | Asks every poller for a hint poll, rate-limited inside the poller.                       |
| `tray.refresh`         | Addon → Main | None                                                             | Polls every account now, then pushes `tray.messages` for each so the popover redraws.    |

`tray.getMessages` is the popover asking for one account's list; the answer is `trayMessages` on the
same addon.

## Title marks

The shared status-item mechanics, glyph rule and dimming rule are in
[`../shared/menu-bar.md`](../shared/menu-bar.md). Magimail adds one mark per account to the title,
chosen by the `menuBarUnreadDisplay` setting:

| Reading                        | Per account                            | Two accounts | What changes when mail arrives    |
| :----------------------------- | :------------------------------------- | -----------: | :-------------------------------- |
| Menu bar icon only (`nothing`) | Nothing; the glyph alone               |          0pt | Nothing                           |
| Unread status dots (`dots`)    | One 6pt dot, 1.5pt gap; 3pt from glyph |       16.5pt | The dot fills or rings            |
| Unread count (`numbers`)       | A two-digit cell, 18.1pt               |         36pt | The digits change, never the cell |

Width follows the account count and the reading, never the mail. Unread status dots draws one dot per
account in account list order, filled when that account has unread and ringed when it does not, so a
dot stays put and changes state rather than disappearing. Unread count draws one cell per account;
a quiet account shows `0` at full strength, because the zero is what keeps that account's position
visible and a dimmed zero vanishes on a coloured bar. Both readings reserve their space whether or
not there is mail, which is why marking a message read in the popover cannot move the glyph or the
popover anchored to it. An account needing sign-in takes a ring or a zero rather than a filled mark,
because its count cannot be trusted.

Count digits keep the account colour and carry a thin `labelColor` outline, at 4% of the font size,
resolved in the bar's appearance. The status item sits on the wallpaper behind the menu bar, so an
account colour can land on a background of the same colour; the outline is the edge that separates a
hue close to the wallpaper's from the bar, in the one colour macOS resolves against that background.
Washing the fill toward `labelColor` was tried first and dropped: it made the marks read as white,
and the outline alone separates the purple account from a purple bar. Dots keep the plain account
colour: they are larger shapes and an outline would crowd a 6pt mark. The popover's dots keep their
fixed colour too, because they sit on the system material rather than the wallpaper.

Unread count reserves two digits. `9+` was two characters too, so an exact count costs nothing until
it passes 99; that crossing grows the cell once by one digit width, about 7.6pt, rather than
truncating the number. The 15pt jump at ten unread that the old dot-plus-count title had is gone.

The popover anchors to the status item button, which grows with the title, so the arrow follows the
item while the item itself no longer moves. The glyph's accessibility description names the accounts
waiting and their counts, or says that an account needs sign-in, because the title is built to be read
at a glance rather than by VoiceOver.

### Migrating the old two switches

`menuBarUnreadDisplay` replaces `menuBarShowDots` and `menuBarShowCount`, whose four combinations
included a total count that duplicated the Dock badge. On load, both true and count-only become
`numbers`, dots-only becomes `dots`, and neither becomes `nothing`. The old keys are dropped rather
than kept in sync, so an explicit `menuBarUnreadDisplay` wins over a stale boolean.

## Popover layout and sizing

The single fixed width and the content-driven height are the shared popover rules in
[`../shared/menu-bar.md`](../shared/menu-bar.md). Magimail's width is `TrayPopoverMetrics.width`,
340pt, and its list stops growing at `maxListHeight`, 320pt, then scrolls.

### The list header

`RECENT` is drawn whether or not anything is waiting, with a green tick and "All caught up" at its
trailing end when nothing is unread; the title keeps describing the rows, and the status sits where a
group header's accessory goes. The row never moves, so reading the last unread thread changes only
that trailing end. The status is hidden while an exception banner is up, and under the unread filter
the empty list says "No unread messages" instead.

### Account filter menu

A menu in the header narrows the list to one account, sitting beside compose and the gear. It appears
once there are two accounts to choose between.

The menu lists "All Accounts" with the total unread count, then one item per account carrying its
colour dot and its own count. The dot is filled when mail is waiting and a ring when it is not, the
same mark the main window's toolbar switcher uses. An account whose session has expired shows an
orange warning triangle instead, and sheds its count: the poller behind it has stopped, so the number
is one nobody should read.

Each item is a `Toggle`, which AppKit draws as a tick beside the account showing. Selecting an
account sets the filter to it, so the ticks behave as a radio group and "All Accounts" is the way
back. The selection also decides which account the header's compose button targets; see
[`quick-compose.md`](quick-compose.md).

### Which account a search runs in

A Gmail search runs inside one account's session, so the popover has to name one. The placeholder
says which, and where the results appear: "Search Personal — opens in app". `tray.search` carries
that account, and the main process switches to it before loading the search URL, so the window lands
on the results rather than on another account's inbox.

The filter names the account whenever it is set. With the filter on "All Accounts" and more than one
account configured, the accounts hang off the field's own magnifier icon as an `NSSearchField`
`searchMenuTemplate`: each one by name, with its colour dot and a tick on the account a query would
go to. AppKit draws the chevron and owns the hit target, so the field keeps the popover's full width.
The dot is the same colour as the accent pill on that account's rows, so the menu says where a query
goes without spending a word on it. The tick follows the account the placeholder names rather than
whatever was last clicked, so it sits on the first account before anything has been picked;
`TraySearchField` rebuilds the menu on every update, which is what keeps the two in step.

The menu carries none of AppKit's recents tags, `NSSearchFieldRecentsMenuItemTag` and its siblings. A
search field reads those tags to manage a recent-search list and rewrites the items carrying them;
untagged items it passes through as written, which is why plain `NSMenuItem`s behave as an ordinary
menu here.

### Verification code hero band

When a recent email received within the configured retention duration contains a one-time
verification code, the popover draws a hero band directly below the header matching Magical's
hero band. The band carries an accent pill in the account's colour, the sender or service name,
elapsed time, the code in large monospaced text, and a prominent "Copy" button. Clicking "Copy"
places the code on `NSPasteboard.general` and shows "Copied" for two seconds; clicking the band
opens the thread in Magimail. Triaging the message or reaching the expiration duration removes
the band immediately.

How a code is found, including the Gmail OTP fallback and its cache, is in
[`verification-codes.md`](verification-codes.md). The hero band takes the newest recent verification
code; a newer verification-looking message is looked up before falling back to an older
message's fast-path code.

## Getting a newer list

The mailbox poller runs on its configured interval (see [`unread-counts.md`](unread-counts.md)), so what
the popover shows on opening is as old as the last tick. Two things shorten that.

Opening the popover sends `tray.popoverOpened`, and every poller takes it as a hint. Hints are
rate-limited inside the poller's `requestImmediatePoll()` rather than obeyed, so opening the
popover repeatedly is not a way to hammer Gmail.

The gear menu's **Refresh Inbox**, on ⌘R, is the way to force one. It calls `pollNow()` on every
account, waits for them all, and then pushes `tray.messages` per account. That push is what makes the
refresh visible: messages are otherwise pulled, with the popover asking through `tray.getMessages` as
the popover opens, so a poll answered after that would sit in the main process until the popover was
closed and reopened. `TrayModel.isRefreshing` disables the item while a poll is out, and any state
arriving from Electron clears it, whether that is a changed unread count or a fresh message list.
The popover stays open throughout, because the point is watching the list it is already showing get
newer.

## Thread list source and `TrayModel` state

### The ledger's rows

The ledger keeps recent rows, read and unread, so the popover can show recent context after inbox
zero. It also applies local triage immediately, so the popover and the badge cannot disagree about a
thread the user just acted on. How the feed and local cache fill the ledger, and how the total is
composed, is in [`unread-counts.md`](unread-counts.md).

`TrayModel` keeps its own copy of the threads it was last handed, replacing the account's whole list
on each payload:

```mermaid
flowchart TD
    Push["New message payload"] --> Replace["Replace the account's list"]
    Replace --> Local["Apply an unsettled local read state, if any"]
    Local --> List["Local list (sorted by timestamp)"]
    List --> Popover["Render Inset Message List"]
```

The payload is not persisted on the Electron side. Each `tray.getMessages` pull, and each forced
refresh, asks `MailboxSource.getRecentMessages()`, which refreshes the ledger from the local cache, so
the popover opens on what Gmail last wrote plus any local triage not yet confirmed. A read that could
not run — a suspended or still-loading view — leaves the last list in place rather than blanking it;
only a read that returned nothing clears the popover. An archive or trash from the popover pulls its
row at once and suppresses a stale copy until the ledger drops it.

An unread thread is drawn the way Mail and Messages mark unread: a filled dot in the account's accent
colour at the end of the subject line, the sender and subject at full strength, and a faint accent tint
on the row. A read thread has no dot, a faded accent pill, secondary text, and no tint. The dot is the
primary signal — it holds up under vibrancy and in dark mode where a low-opacity fill can vanish — and
sits away from the accent pill so the two do not read as one glyph.

1. **A thread missing from a newer payload is gone**, not carried as a muted row: the ledger keeps
   read rows too, so absence means archived or deleted.
2. **Inbox zero still shows recent context**, because the ledger keeps read rows rather than ageing
   them in place.
3. **Items are pruned by count alone** in the popover, not by age. `TrayModel.retentionLimit` keeps
   twenty threads per account, matching `RECENT_TRAY_MESSAGES` (twenty), the number Electron asks the
   ledger for.

### Category symbols mapping

When Gmail categories are present, threads display an unweighted SF Symbol beside the timestamp:

| Category   | Gmail Tab      | SF Symbol                      |
| :--------- | :------------- | :----------------------------- |
| Primary    | Inbox Tray     | `tray`                         |
| Social     | Two People     | `person.2`                     |
| Promotions | Price Tag      | `tag`                          |
| Updates    | Info Circle    | `info.circle`                  |
| Forums     | Speech Bubbles | `bubble.left.and.bubble.right` |

The mapping is duplicated on purpose, in `MailCategory.swift` (the dylib) and `WidgetCache.swift`
(widget extension): the dylib runs in the app process and the extension in a sandboxed bundle of its
own, with no shared framework to hold one copy. Primary draws its own symbol (`tray`) rather than being left blank, so "Primary"
cannot be read as "Not Yet Classified".
