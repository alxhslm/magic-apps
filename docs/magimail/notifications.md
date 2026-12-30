# Notifications

How an unread becomes a native banner, which category its thread is in, and what the dock badge
counts. Banners are delivered by the shared `postNotification` in
`packages/core/src/notifications.ts`, whose contract is in
[`../shared/notifications.md`](../shared/notifications.md). The mailbox source and its
poller are in [`unread-counts.md`](unread-counts.md); a banner's buttons, and every other way Magimail acts
on a thread, in [`actions.md`](actions.md).

## What makes a notification

```mermaid
graph TD
    A["Timer / Wakeup"] --> B["Poll the mailbox source"]
    B --> C["New unread messages and counts"]

    C --> D["Update Dock Badge & Menu Bar Item"]
    C --> E["Compare message IDs against the seen set"]

    E -->|New Message ID| F["Construct Native Notification"]
    F --> G["Post via Electron Notification (UNUserNotificationCenter)"]
    G --> H["Record message ID in the seen set and persist"]

    E -->|Already Seen| I["Skip Banner (No duplicate)"]
```

### Two gates

A message is announced only if it passes both:

| Gate      | State                    | Question                             |
| --------- | ------------------------ | ------------------------------------ |
| Id        | `seenIds`, capped at 500 | Has this id ever appeared in a poll? |
| Watermark | `lastIssuedAt`, epoch ms | Did it arrive at or after the mark?  |

Both are persisted per account in the poller's state file. Every unseen id is recorded whether
or not it is announced, so a message the watermark holds back cannot resurface later if the mark
falls behind it. The watermark only ever subtracts from what the id gate admits, so a mistake in it
can cost a notification but never produce a duplicate.

The id gate blocks anything the poller has ever observed unread, permanently and without timestamps:
read a message, mark it unread again five minutes later, and no second banner fires. The watermark
covers what the id gate cannot know about: mail that predates the install, mail read between two
polls so no poll ever saw it, and ids evicted by the 500 cap.

### Arrival

A banner is an event, _this arrived_, while the badge, the menu bar count and the widgets are state,
_this is unread right now_. The ledger owns the state; banners are dispatched from the poll's new
messages. The tray and widgets read the ledger, so a message marked unread reappears in both. Gmail's
own web notifications are refused at the session, so a message produces one banner rather than one
from the page and one from the app; see
[`../shared/notifications.md`](../shared/notifications.md#the-page-cannot-post-notifications). The dock
badge reads one or the other by mode; see [what the dock badge counts](#what-the-dock-badge-counts).

### Dedup window

`ARRIVAL_TOLERANCE_MS` is one hour, and the comparison is
`issued >= lastIssuedAt - ARRIVAL_TOLERANCE_MS`. `issued` is when a message was sent, not when it
landed, so mail delayed in transit arrives stamped earlier than mail that overtook it: greylisting
retries after five to fifteen minutes, relays back off further, and a sender's clock can be wrong.
Against a bare mark those deliveries would sit behind it and never be announced. An hour covers
realistic delay and skew while staying far short of the timescale on which people triage mail back
to unread; the id gate is unaffected, so the triage case is still suppressed, and a message the
tolerance re-admits is announced once, because announcing it records its id.

The mark advances to the newest arrival across every message in the poll, not only the announced ones,
so it tracks the mailbox rather than the notifications. However long the app was shut, mail that
arrived after the mark still announces. Four edge cases:

- The mark is capped at now, so a message dated in the future (spam routinely is) cannot drag it past
  every genuine arrival.
- The comparison is `>=`, because message timestamps have one-second resolution.
- A message whose date cannot be parsed is announced, and does not move the mark.
- State written before the watermark existed reads `lastIssuedAt` as 0, so the first poll announces
  on id alone.

Reopening after a long absence announces everything that arrived meanwhile, in one burst.

## Withdrawing a delivered banner

Magimail removes a delivered banner when the thread it announced is opened, triaged or no longer
unread. `notification-manager.ts` records every banner it posts in a bounded per-account list,
sealed as `delivered-banners/<accountId>.json`. That record is what lets a banner delivered before a
relaunch still be withdrawn after one. Each entry keeps the feed entry's message id and the thread id
banner actions address.

Withdrawal matches every form Gmail uses for a thread: the message id, the thread id banner actions
open (`toGmailUrlId(msg.id)`), a hex or decimal form of either, a `thread-f:` permalink reference,
and the canonical `FMfcgz…` id the page rewrites the hash to. Opening a thread also reads the legacy
thread and message ids from the rendered conversation, not only the URL, because Gmail rewrites the
address to its canonical form and the id it was opened with no longer appears there. Every banner
whose message id or thread id matches the affected thread is removed.

A banner is withdrawn when:

- its thread is opened, from a banner click, a popover row, a deep link, or a click inside
  Gmail. A successful open and a navigation that lands on a thread route both clear its
  banners.
- triage succeeds: archive, delete or mark read. Mark unread does not remove the banner, and a
  triage that failed leaves it in place. Copy Code writes the code to the clipboard and leaves
  the banner, because the mail is still unread.
- a poll or cache read shows a previously unread thread is no longer unread. The mailbox
  source reports those ids in `MailboxChangeEvent.delta.removedMessageIds` for both sources;
  the cache reconcile fills that delta from rows it moved from unread to read.
- the first reconciliation after a launch shows a persisted banner is already stale. A
  complete feed omits a banner whose thread was read while the app was closed; a cache row
  carrying `unread: false` does the same. A truncated feed cannot prove absence, because the
  thread may sit beyond its entry window, so it withdraws nothing on that basis.

The record is capped at 500 entries per account and is removed with the account, along with
its banners. The sealed-file table is in
[`../shared/sessions-and-security.md`](../shared/sessions-and-security.md#which-files-are-sealed).

## How a notification is formatted

The title, subtitle and body order, and why a subject is the subtitle rather than the body, are the
shared formatting contract in [`../shared/notifications.md`](../shared/notifications.md).

The Gmail category is drawn as a PNG at build time and passed as `icon`, which Electron turns into a
`UNNotificationAttachment` and macOS draws as a thumbnail on the trailing edge of the banner. This is
the only channel available: an app has no say over a banner's icon, which is always its own, and no
API overrides it per notification. The glyph is baked in a mid grey, because the banner's background
follows the appearance while the image does not. A missing image posts the banner without it.

`threadIdentifier` is the category, so Notification Center stacks banners per category and a pile of
promotions can be cleared without disturbing the rest.

### One-time verification codes

When a new unread email contains a one-time verification code, the notification uses the
`magimail.message.verification` category. This adds a **Copy Code** button in addition to Mark Read
and Archive. Clicking **Copy Code** writes the code to the clipboard from main without bringing the
app forward.

The subject and snippet are the fast path, and a message that carries its code there posts at once.
A message that reads like a verification email but has no code in those fields starts a lookup in
the account's Gmail view and holds its banner for up to 10 seconds. The lookup wakes the account if
it is asleep, routes to the thread, and reads Gmail's own OTP card from its `data-card-id` suffix
and the code's `aria-label`; it never presses Copy code or touches the clipboard. Opening the thread
marks the message read in Gmail, so the mailbox source protects the row for the length of the
lookup, clicks Gmail's own Mark as unread control before restoring the route, and falls back to the
direct write if that click is refused. A message the user triages during the lookup keeps that
triage. If a code is found the banner posts
once with Copy Code, and if Gmail shows none or the timeout passes it posts with the ordinary
actions. Ordinary messages never wait behind it, and a message read or triaged while its banner is
held is dropped rather than posted. The lookup is cached per message, so later polls do not wake
Gmail again for the same mail; a message Gmail shows no card for stays cached as a miss for five
minutes.

## Which category a thread is in

Category resolution, the primary residue and the failed-fetch fallback are in
[`unread-counts.md`](unread-counts.md#categories). `dispatchNotifications` applies the same primary
fallback, because the banner needs a row of the settings matrix and primary is least likely to be
silenced. The category and action contract, and the rule that sound belongs to the category level
rather than a global switch, are in [`../shared/notifications.md`](../shared/notifications.md). Main
checks `isAccountMutedByFocus` before posting; the extension vends no notification predicate, as
[`focus-filters.md`](focus-filters.md) records.

## What the dock badge counts

The badge has three modes, set in Settings → Appearance → Dock & Menu Bar and stored as `dockBadgeMode`:

| Mode          | Counts                                    | Source                               |
| ------------- | ----------------------------------------- | ------------------------------------ |
| `allUnread`   | Everything unread right now (the default) | The account's `MailboxSource` ledger |
| `newArrivals` | Mail that arrived and is still waiting    | `activeArrivals`                     |
| `off`         | Nothing                                   | None                                 |

The switcher and the menu bar ignore the setting and always read the backlog per account, because
both answer what state each inbox is in. The menu bar's display setting chooses whether that state is
a dot, a number or nothing; it does not choose which count it reports. See
[`menu-bar.md`](menu-bar.md#title-marks).

The two modes exist because the same number means opposite things to different people. At inbox zero
the badge should read 1 the moment anything lands. With four thousand unread it reads a permanent
red `4000` that never changes and therefore never tells them anything, and the usual fix is to switch
it off entirely, which also loses the signal. `newArrivals` is the iOS Mail model: count what arrived
while you were away, and leave the backlog out.

Only reading the mail decrements it. Clearing the badge on window focus is not the rule, because
Magimail is brought forward to write one mail, check a calendar invite or search for an attachment,
and clearing would lose the mark on mail you have not looked at. The set of unhandled arrivals is
`activeArrivals`, maintained by `trackArrivals` on every poll:

1. Everything `newMessages` announced this poll joins the set.
2. Everything no longer unread leaves the set; a dropped id was read, archived or deleted. The
   ledger decides read state, as [`unread-counts.md`](unread-counts.md) explains.
3. Arrivals in a category set to `off` are excluded on the way in and on the way out alike, the same
   categories the ledger's displayed base subtracts, so both modes count the same mail.

Arriving and being read between two polls therefore nets to nothing.

### Persisted set

`activeArrivals` is written to the poller's state file alongside `seenIds` and `lastIssuedAt`,
because quitting with two unhandled arrivals must still read 2 on the next launch: by the time a
fresh set is built, every listed message is merely unread, and nothing distinguishes the two
that arrived. Only ids are stored; nothing downstream needs a time.

The count is also read back before the first poll, because waiting for the first fetch left the badge
blank for a few seconds at every launch and read as though it had cleared itself. The unread total is
seeded the same way, from `unread-counts.json`, which the mailbox source writes a few seconds after
the count settles; [`unread-counts.md`](unread-counts.md#what-survives-a-restart) has the detail.
`accounts.json` no longer carries a count at all.

### Poll cadence

`newArrivals` cannot use the sidebar DOM observer, which knows what is unread, not what arrived, so
the count comes from the mailbox source and moves at poll cadence. A mailbox change hint re-polls
within about a second of the click, so reading a new message clears it promptly. The poll intervals
are in [`unread-counts.md`](unread-counts.md#feed).

## Process identity

Banners carry the app's identity because the app is what posts them; see
[`../shared/process-model-and-ipc.md`](../shared/process-model-and-ipc.md). A development build posts
under Electron's identity.
