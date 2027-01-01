# Unread counts

Each account has one unread count and a list of recent rows. `MailboxSource` (`HybridFeedSource`)
owns both, and lives for the life of the process in `MailboxSources` rather than the window's
manager; closing or rebuilding the main window reuses it. `UnreadLedger` is the part that turns a
feed or cache read into a change. The dock badge, menu bar, toolbar switcher, popover and widgets
all read the source.

## What the ledger keeps

- **Rows.** Read and unread threads with category, subject, sender, snippet, message time and the
  source time that last set the row. Newest first, 20 returned by default, 200 kept. Read rows stay
  in the list until they are archived or deleted; then they are hidden at once.
- **The count.** Total, per-category counts, raw `fullcount`, `activeCount` and `hasState`. In a
  backlog the tracked rows are the newest slice; the total is the whole mailbox.

## Where the inputs come from

### Feed

The feed is Gmail's unread endpoint, fetched with `ses.fetch` on the account's partition. It carries
`<fullcount>`, the whole unread total, and `<entry>` blocks, the newest unread threads. The feed
lists only unread mail, so an id leaving it was read, archived or deleted; the feed cannot say
which.

An entry names its thread by the thread's newest message: the entry id, and the id the row is
keyed on, is that message's. A thread that gains a second message therefore leaves the feed under
the older id and comes back under the newer one. The ledger joins the new entry to the row for the
old id by subject and sender when the old id is no longer listed, replacing that row rather than
adding a second one and leaving the first read. The cache row names the same newest message, so
when the cache is available the two agree on the id directly.

The entry's `<summary>`, however, is the oldest unread message's snippet even though its id and
`<modified>` time are the newest message's. The feed carries no newest snippet, so without the
cache the row's snippet stays on the older message; the ledger can still keep one row per thread
and give it the newest time. The hero band can still ask Gmail for the newest message's displayed
verification code when the row looks like a verification email, as
[`verification-codes.md`](verification-codes.md) describes.
When the cache is available its row names the newest message and carries its snippet, and a later
feed poll only fills an empty snippet rather than overwriting that newest one with the older
summary.

A complete feed has a `fullcount` no larger than its entry count, so a thread missing from the
entries is not unread. A truncated feed has a larger `fullcount`, so the entries are only the newest
slice. A thread missing from a truncated feed may simply be outside the window.

`sourceAsOf` is the response's `Date`, capped at receipt and falling back to the feed's root
`<modified>`. It is the generation time. The ledger subtracts the read-path grace from it.

| Poll state                    | Interval                                                   |
| :---------------------------- | :--------------------------------------------------------- |
| Mains power, idle             | Configured interval, 60 s by default                       |
| Battery, idle                 | Configured battery interval, 180 s by default              |
| Window focused on the account | 5 s on mains, 8 s on battery                               |
| Mailbox change hint           | [Shared hint debounce](../shared/polling.md#hint-debounce) |
| Suspended                     | Paused, then an immediate poll on resume                   |

The timer, power-source switching, hint debounce and in-flight guard are `PollCadence` in
`@magic-apps/core`; the intervals above are what Magimail configures. Magimail has no failure
backoff: a failed poll leaves the next poll at its configured interval.

A poll reports `ok`, `auth_required`, `restricted` or `network_error`. Only `ok` changes the ledger.
A failed poll tells the ledger nothing, so the count stays where it was. A response with no
`<fullcount>` is not a feed. The policy-block page is checked first because it is HTML too.

### Local cache

Gmail's local cache supplies the read state the feed lacks. The reader runs in the account's
renderer, decodes Inbox rows that are not in Trash, and returns the newest ones with their real read
flag, category, subject, sender, snippet and time. It also returns the cache's last item-sync time
as `CachedInboxSnapshot.asOf`.

A cache row is a whole thread, and Gmail stores every message of it in the row. The row is
described by the thread's **newest** message: its Atom id, its sender, its snippet and its own time.
Read flag, category and inbox membership come from the thread's messages together, because a thread
shows unread while any message in it is unread. That newest message is what joins the row to the
feed's entry for the same thread, whose id is a message id too. Keyed on the thread's first message
instead, the row names a message the feed has stopped listing: the ledger sees two threads, the
cache re-marks the older id unread, and the thread's latest time lands on the older message's
snippet, which sorts an outdated verification code ahead of the newest one.

The row also carries the references a `/sync/` write needs: the thread's own `thread-f:`
reference, and the reference of each message in the thread (`msg-f:` or `msg-a:`). A label change
applies only to the messages a mutation names, and the unread label can be on any of them, so the
direct write names them all. The Atom feed carries only the newest message's id, which is why the
references come from the Inbox snapshot rather than from the feed.

For a row the ledger already has, only a snapshot with a sync time can change its unread flag; a
snapshot without one fills in metadata only. A thread the ledger has not seen is added with the
cache's read state. A cache read runs when the popover or widget pulls rows (`getRecentMessages`),
on refresh, on a mailbox change hint, and when the window wakes. The ledger maintains a monotonic
revision number, incremented whenever observable state changes (unread count, category breakdown,
backlog state, or recent message turnover, read flags or snippets). If a cache read or poll advances
the ledger revision, the source emits a change event and persists the counts. This ensures zero-sum
turnover (e.g. an email marked read as another arrives) and category shifts emit immediately without
relying only on total count changes.

### An account with no cache database

Some accounts' Gmail never creates its IndexedDB cache database, and the cache reader answers
`no-db`. `createInboxSource` then reads from Gmail's thread-list query (`/sync/u/<n>/i/s`), which
carries the same rows. `parseThreadListSnapshot` turns the answer into the same snapshot shape, so
the ledger reconciles it through `reconcileWithCache`. Learning that takes one cache read with a
live view; after that the query needs no renderer, because the partition's cookies and the captured
`/sync/` headers authenticate it.

A read is capped at 100 messages (`MAX_THREAD_LIST_LIMIT`), at about 2 KB per message, and the hint
path takes one read rather than the cache's reread loop. A thread-list snapshot is stamped with the
local clock, since its answer is the server's state when asked, so a complete Atom feed never marks
one of its rows read. Whichever source answered reports the account as having an Inbox source and
passes on its category counts, so a cache-less account needs no Atom sub-polling for categories the
sidebar does not show.

### How they merge

The ledger uses both inputs. The feed says which threads are unread and gives the total. The cache
gives the read state and fills in category and metadata. Each read changes rows and the count. It
does not clear a pending action by itself.

```mermaid
flowchart LR
    Feed[Feed] --> Ledger[UnreadLedger]
    Cache[Local cache] --> Ledger
    List[Thread list] --> Ledger
    Ledger --> Count[Unread count]
    Ledger --> Rows[Recent rows]
```

If the feed is complete, its entries are the whole unread set. A cache row for a thread the feed
left out cannot make it unread. The cache may still fill in metadata, and a read row can stay in the
list. If the feed is truncated, it cannot prove a thread is gone, so the cache may still add an
unread thread from outside the window.

A cache read also drops read rows the snapshot no longer lists. It leaves unread rows and rows with
a pending action alone: a missing unread thread is not proof that it was read. When the cache moves a
row from unread to read it reports the id in the change event's `removedMessageIds`, as an Atom
reconcile does for its dropped ids, so a delivered banner can be withdrawn for either source.

## Two counts

There are two: the raw unread count, and the same count filtered by the notification settings.

- **Raw** counts every category. The menu bar, the tray and the widgets show it.
- **Filtered** counts only categories whose setting is not `off`. The dock badge shows it.

`MailboxSources` chooses which categories the filtered number includes, because it reads both the
settings and the account list. The ledger reports `byCategory` and the raw total, and answers
`getUnreadCountFor(categories)`. The filtered number is asked for rather than stored because a
backlog needs the feed's `fullcount` and the per-category sub-feed counts, which only the ledger
holds.

## How the count is worked out

The count starts with what the feed says is unread. Subtract each local read, archive or trash the
feed has not confirmed, and add each local mark-unread it has not confirmed. The result never goes
below zero.

- **Complete feed.** Counts the tracked rows, because the feed listed everything it counted.
- **Truncated feed.** Starts at `fullcount` and, for a filtered count, subtracts the sub-feed count
  for each category left out, capped at the total.
- **Before the first poll.** Counts the tracked unread rows.

Across accounts, the dock badge and menu bar sum their own number over the accounts the Focus Filter
includes; the toolbar switcher shows every account's own total, which is the unfiltered one. That
sum is taken once, where the attention surfaces are written, so the tray, the widget cache and the
badge cannot disagree over it. See [`focus-filters.md`](focus-filters.md).

## What survives a restart

The mailbox source keeps the counts between launches in `unread-counts.json`, encrypted, so a launch
draws the tray from the last known number rather than from zero. See
[`sessions-and-security.md`](../shared/sessions-and-security.md#which-files-are-sealed).
Account removal stops the account's source through `MailboxSources.forgetAccount()` and purges its
entry in `unread-counts.json`, its `atom-state/` file and its delivered-banner record, even when no
main window is open. `forgetMailboxAccount()` is the fallback when no source exists. Startup sweeps
any orphaned state via `sweepOrphanedMailboxState()`.

## Categories

The feed carries no category per entry, so the poller looks each id up in Gmail's four category
sub-feeds. A message in none of them is primary, because Gmail's tabs do not overlap. Results are
memoised by id and dropped when the thread leaves the feed. Before the poll reports, it fetches only
the sub-feeds the count needs: every category turned off, every category it has not classified yet,
and all four when a new message arrives. The rest are classified afterwards. A failed sub-feed
classifies nothing, and an unclassified entry counts as primary for that poll. The tray and widgets
take category from the ledger rows, which the local cache fills.

The four paths live in `categoryFeedUrl` in `atom-poller.ts` alone, so
`tools/canary/checks/gmail-categories.mjs` asks for the same addresses the poller asks for and a
path that moves cannot keep passing in a copy beside it. That check reads every sub-feed live with
the production parser and runs `resolveMessageCategory` over what came back.

### Which sub-feeds an account needs

The open page reports which category tabs it really shows, in the same `DOM_UNREAD_UPDATE` message
as its counts. `MailboxSources` turns that report, the notification settings and whether an Inbox
source answers into the list of categories whose sub-feeds the poller must ask for. A category
counts only when the settings name it and do not turn it off. It is absent, so worth a sub-feed,
when the page does not show it: folded under Categories, collapsed under More, or never rendered. An
account with no Inbox source has no counts of its own, so every counted category is absent. The
poller is told the list with whether its account is the one on screen; the focused account polls at
the fast interval above and is asked to look as soon as it needs a sub-feed, and a background
account waits for its next poll. A view that is released takes its report with it, so the tabs are not
pinned to whatever Gmail last showed.

The per-account category state lives in `MailboxSources` rather than with the window. The last
count per category, which of them came from the local cache and whether an Inbox source answers all
outlive a rebuilt window, so the new window polls with what the old one knew; the sidebar report is
the page's, and goes when the page does. `MailboxSources` does the counting too: the total over the
counted categories, the choice between the ledger's total and the cached one, the categories an
account needs sub-feeds for, and the merge rule. The merge keeps a category the report leaves out,
and a count the cache gave a category is not overwritten by the sub-feed, which counts archived
mail as well.

## Paging and arrivals

`fullcount` is the whole unread total. The entries are the newest slice, of a size Gmail does not
document. `allUnread` comes straight from `fullcount`; categories turned off are subtracted from
their sub-feeds' `fullcount`. `newArrivals` is built from the entries, so it can fall short when the
feed is truncated. `arrivalsIncomplete` is set when `fullcount` exceeds the entries; the badge then
renders `12+`, and across accounts one short account makes the total a `+`. The arrival set is in
[`notifications.md`](notifications.md).

## Local actions and grace

A local action changes the row at once and records what it did. While the action is being sent,
neither the feed nor the cache can change that row. When it succeeds, the ledger records the
confirmation time and asks Gmail to refresh. When it fails, the ledger puts back the previous read
state and source time, or removes a row the action created, and emits a change.

After that, a feed or cache read can change the row only if it is at least as new as the row's
source time.

- **Feed.** The feed is generated at `G` and trusted from `G - 5s` (`ATOM_READ_PATH_GRACE_MS`).
  Gmail serves it no-store with no `Age`, so the grace covers the read path, not an HTTP cache. An
  entry changed at or after the action's confirmation wins immediately.
- **Cache.** A cache read can update category and metadata, but it cannot clear a pending record.
  The feed may still count the thread, so the adjustment stays until the grace period passes or the
  feed proves the state.

A complete feed that leaves out a pending local read, archive or trash confirms the action. A
truncated feed cannot confirm by omission, because the thread may have moved out of the window; it
waits for the grace to pass. A pending mark-unread is confirmed as soon as the feed lists the
thread; if the thread is absent, it waits.

Archiving or deleting a read row hides it at once and writes a record that does not change the
count, so a failed action can restore it. A stale cache cannot bring it back. Deleting an unread row
hides it at once and keeps its counting record. Marking a read row read again, or marking an
already-unread thread unread, writes no record.

## Refresh

Refresh changes when the feed and cache are read; it does not override the ledger. A pending action
keeps its usual grace period, and a response that still shows the old state may have been generated
before the action, so it is not evidence that the action failed.

`refresh()` polls and then reads the cache. A mailbox change hint reads the cache and asks for a
poll. A window wake presses Gmail's refresh control and refreshes. **Refresh Inbox** does all of
that across every open view and pushes each account's rows to the popover.
