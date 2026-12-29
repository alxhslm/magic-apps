# Live canaries

Two canaries hand Google's live responses to the parsers the apps ship, so a change on Google's side
reaches this project as a failing check rather than as a bug report. Unit test fixtures pin what the
parsers do with saved responses; only a live run says the live responses still look like them.

```mermaid
flowchart LR
    F["Google's live feed"] -->|"fetched inside a signed-in page"| C["Canary module"]
    C -->|"the answer, unparsed"| P["Production parser, loaded from the app's build"]
    P -->|"counts, types and index positions"| T["Check table"]
```

| Canary     | Module                                  | Asks for                                 | Measured against                                                    |
| :--------- | :-------------------------------------- | :--------------------------------------- | :------------------------------------------------------------------ |
| Calendar   | `tools/canary/checks/calendar-sync.mjs` | the sync feed, `sync.prefetcheventrange` | [`calendar-decoder.ts`](../../apps/magical/src/calendar-decoder.ts) |
| Gmail Atom | `tools/canary/checks/gmail-atom.mjs`    | `/mail/feed/atom`                        | [`atom-poller.ts`](../../apps/magimail/src/atom-poller.ts)          |

The check modules and their unit tests live under `tools/canary/checks/`, and a driver reaches them
from outside that folder. Both run in plain Node. Each loads its app's production parser from the
build the app ships (`apps/magical/dist/calendar-decoder.js`, `apps/magimail/dist/atom-poller.js`)
with Electron stubbed, and takes a transport that fetches the feed from a signed-in page. A driver
can therefore run either check with the app not running. `tools/wire-canary.mjs` is the Magical-app
driver, and the [`running-the-canaries`](../../.agents/skills/running-the-canaries/SKILL.md) skill is
the procedure for running them. The DOM drift canary in `tools/dom-drift.mjs` is a separate check
over the apps' markup, covered in [`dom-labels.md`](../shared/dom-labels.md#drift-canary).

## What each check verifies

### Calendar sync

The check asks a signed-in `calendar.google.com` page for the sync feed and reads the answer with
Magical's production decoder. It sends its own `f.req` body, with a pinned client build label and
capability block rather than the poller's, so a drift in either fails a check instead of changing the
question the run asks.

| Row                | What it pins                                                                                                                                                                                          |
| :----------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Anti-XSSI Guard    | the body opens with the `)]}'` prefix the decoder strips                                                                                                                                              |
| JSON Parse         | the stripped body parses as JSON                                                                                                                                                                      |
| Action Token       | `[0.0]` is `prefetcheventrangeaction.perr`                                                                                                                                                            |
| Sync Token         | `[0.2.0]` is a non-empty string                                                                                                                                                                       |
| Calendar Blocks    | `[0.2.1]` holds at least one calendar                                                                                                                                                                 |
| Event Tuples       | at least one event tuple was extracted; the row skips on a window with no events                                                                                                                      |
| Pinned Indices     | each tuple's ID and status are the types `IDX` names, a live event's start and end are timestamp tuples, and the summary, recurrence, event type and attendees fields are the types the decoder reads |
| Production Decoder | `parsePrefetchEventRangeResponse` parses the whole answer without throwing                                                                                                                            |
| Schema Drift Diff  | every non-null position the tuples carry is one `IDX` names, and the row lists any position that is not                                                                                               |

The `Coverage:` rows report which feed features the polled window exercised. A row skips when the
window holds none of that feature, so an empty calendar passes with every coverage row skipped.

| Row                         | Feature                                                               |
| :-------------------------- | :-------------------------------------------------------------------- |
| `Coverage: Recur (COUNT)`   | a series with a fixed occurrence count                                |
| `Coverage: Recur (UNTIL)`   | a series with an explicit end date                                    |
| `Coverage: Video Conf`      | a Google Meet link or a conference entry point                        |
| `Coverage: Attendees`       | a guest list                                                          |
| `Coverage: All-Day`         | an all-day bound encoded as a midnight-UTC timestamp                  |
| `Coverage: Tombstones`      | a cancelled event, delivered with `IDX.status` 2                      |
| `Coverage: Recur Instances` | a materialised or exception occurrence                                |
| `Coverage: EXDATE Rules`    | a series carrying an `EXDATE` exclusion                               |
| `Coverage: Special Kinds`   | a non-default event type: Focus Time, Out of Office, Working Location |
| `Coverage: Reminders`       | a custom notification override                                        |

### Gmail Atom

The check asks a signed-in `mail.google.com` page for `/mail/feed/atom` and reads the answer through
Magimail's production poller. The feed has to be asked from a mail page, because Google answers it
same-origin only and a request from the calendar page fails on CORS. It drives the poller's pure
exports, `parseAtomXml`, `toGmailUrlId` and `messageArrivedAt`, rather than an `AtomFeedPoller`
instance, so it writes no `atom-state` file and tracks no seen ids.

| Row               | What it pins                                                                                                                                    |
| :---------------- | :---------------------------------------------------------------------------------------------------------------------------------------------- |
| Production Parser | `parseAtomXml` reads the feed without throwing                                                                                                  |
| Full Count        | the feed carries a non-negative whole number as `<fullcount>`                                                                                   |
| Feed Modified     | the feed root's `<modified>` reads as a timestamp; the row skips when the feed carries none, since the poller falls back to the response `Date` |
| Entries           | the feed lists unread mail; the row skips on an inbox holding none                                                                              |
| Message ID        | every entry resolves a message id                                                                                                               |
| Thread ID Mapping | each entry's `threadId` is `toGmailUrlId(id)` and agrees with the message id the entry's link names                                             |
| Entry Fields      | `from`, `subject` and `snippet` are strings, the link is on `https://mail.google.com/`, and `messageArrivedAt` returns a time                   |

## What a failure means

A failed row says Google's answer no longer matches what the app's parser expects. The fix belongs in
the parser, not in the canary: for the calendar that is `IDX` or the tuple reading in
`calendar-decoder.ts`, and for the Atom feed it is the field or the id mapping the row names in
`atom-poller.ts`. A row that reports the production parser throwing names the same place.

A row that skips is coverage, not drift. It says the window or the inbox held nothing of that shape,
which is why a pass on an unseeded calendar or an empty inbox shows the feeds still decode rather
than that their features were exercised.

A run that never reached a signed-in session is not a verdict on the wire format. For the calendar
that is an HTTP 401, a `ServiceLogin` redirect or Google's unauthenticated error envelope; for the
Atom feed it is a 401, a `ServiceLogin` page or an HTML page with no feed in it. Magimail's poller
reads all of those as `auth_required`. A non-HTML body with no `<fullcount>` is a failed row instead,
so a changed feed reads as drift rather than as a signed-out session.

Neither canary gates a pull request. Google changes its answers independently of any commit in this
repository, so a red run means the feeds moved; run the checks when verifying sync health, after
changing a parser, or on a schedule.

## Privacy

Both checks evaluate live data **strictly in memory**:

- **Zero disk writes and no caching.** No answer or parsed record is saved to disk or to a fixture,
  and the payload is discarded once it has been read.
- **No content in the output.** Nothing prints an event title, summary, description, attendee address
  or meeting link, nor a message subject, sender, snippet or address. Only counts, array lengths,
  index positions, data types and field names are printed.
- **No page titles either.** Google puts the signed-in account's address in a page target's title, so
  a run names a page by its URL host, and `--target` matches a title without printing it.
- **A test account only.** Run against a dedicated test account, never a primary personal profile.

## What the checks cannot cover

- **The app's own plumbing.** A check reads a feed and runs a parser. None of them exercises the
  partition's session fetch, `observeSyncState` and `observeCalendarIds` in `calendar-sync-state.ts`
  and `calendar-identity.ts`, which watch a partition's requests through `webRequest` to learn the
  account and its sync state, or the Atom poller's `atom-state` file and scheduling. The running app
  and the unit tests cover those.
- **Sign-in.** No check authenticates. Each attaches to a page someone has already signed in and
  reports an expired session rather than signing in again.
- **Hosted GitHub Actions runners.** Both feeds need an active signed-in browser session and cannot
  be fetched from an unauthenticated cloud runner.
