---
name: running-the-wire-canaries
description: Check that Google's live calendar sync feed and Gmail Atom feed still parse through Magical's decoder and Magimail's poller. Use when verifying calendar sync or unread counts against Google, after editing calendar-decoder.ts or atom-poller.ts, or when a feed is suspected of having drifted.
---

# Running the wire canaries

Two canaries read Google's live feeds and hand them to the parsers the apps ship: the calendar
sync check in `tools/canary/calendar-sync.mjs` reads the calendar sync feed against
[`calendar-decoder.ts`](../../../apps/magical/src/calendar-decoder.ts), and the Gmail Atom check in
`tools/canary/gmail-atom.mjs` reads `/mail/feed/atom` against
[`atom-poller.ts`](../../../apps/magimail/src/atom-poller.ts).

Both modules run in plain Node. Each loads its app's production parser from the app's build with
Electron stubbed and takes a transport that fetches the feed from a signed-in page, so a driver of
its own can run the same checks with the app not running. Static unit test fixtures verify decoder
logic against saved snapshots, but only a live run against current feeds confirms the apps' parsers
remain up to date.

## What each check verifies

### Calendar sync

The check asks a signed-in `calendar.google.com` page for the sync feed (`sync.prefetcheventrange`)
and reads the answer with Magical's production decoder, loaded from
`apps/magical/dist/calendar-decoder.js`. It checks the envelope, the anti-XSSI guard, the sync
token, the calendar blocks, the pinned indices (ID, status, timestamps, summary, recurrence, event
type) and the decoder's own parse, and it prints a `Coverage:` row for each feed feature the polled
window exercised.

`tools/wire-canary.mjs` is the Magical driver; "Give the calendar canary something to read", "Run the
calendar canary" and the sections after them below are how to run it. "Running both checks on the
canary box" below runs the same checks with no app running at all.

### Gmail Atom

The check asks a signed-in `mail.google.com` page for `/mail/feed/atom` and reads the answer
through Magimail's production poller, loaded from `apps/magimail/dist/atom-poller.js`, so build
Magimail first with `pnpm --filter magimail run build`. The feed has to be asked from a mail page:
Google answers it same-origin only, and a request from the calendar page fails on CORS.

It checks that the feed carries a readable `fullcount`, that the feed root's `<modified>` reads as a
timestamp, that every entry resolves a message id, that each entry's `threadId` is
`toGmailUrlId(id)` and agrees with the message id the entry's own link names, and that the fields
the app reads have the types it reads: `from`, `subject` and `snippet` as strings, a link on
`https://mail.google.com/`, and an arrival time from `messageArrivedAt`.

The check drives those pure exports rather than an `AtomFeedPoller` instance, so it writes no
`atom-state` file and tracks no seen ids. A 401, a `ServiceLogin` page or an HTML answer with no
feed in it is `auth-expired`, which matches the poller's `auth_required`; a non-HTML body with no
`<fullcount>` is a failed check, so a changed feed reads as drift rather than as a signed-out
session.

`createAtomTransport` reaches the feed over CDP from a page already open on `mail.google.com`, and
`runAtomCanary` returns `{ exitCode, checks, reason }` for a driver to report. `tools/canary-box/run.mjs`
is the driver that does, and "Running both checks on the canary box" below is how to run it.

## Privacy

Both checks evaluate feed data **strictly in memory**:

- **Zero disk writes and no caching.** No feed answer or parsed record is saved to disk or to a
  fixture, and the payload is discarded once it has been read.
- **No content in the output.** Nothing prints an event title, summary, description, attendee
  address or meeting link, nor a message subject, sender, snippet or address. Only counts, array
  lengths, index positions, data types and field names are printed.
- **No page titles either.** Google puts the signed-in account's address in a page target's title,
  so a run names a page by its URL host, and `--target` matches a title without printing it.
- **A test account only.** Run against a dedicated test account, never a primary personal profile.

## Unit tests

```bash
pnpm exec vitest run tools/canary/calendar-sync.test.mjs
pnpm exec vitest run tools/canary/gmail-atom.test.mjs
pnpm exec vitest run tools/canary-box/run.test.mjs
```

`pnpm run test` runs them all with the rest of the suite.

## Running both checks on the canary box

On a headless Linux box both checks run without the app at all. `node tools/canary-box/run.mjs`
drives a persistent Chromium container holding a burner account's session over CDP and runs both
checks in one pass: the calendar sync check against the container's calendar page and the Gmail
Atom check against its mail page. Each check loads its parser from the app's build, so build the
core and both apps first:

```bash
pnpm --filter @magic-apps/core run build
pnpm --filter magical run build
pnpm --filter magimail run build
node tools/canary-box/run.mjs
```

The driver prints each check's table and one closing line covering both. `--endpoint <url>` points
at another CDP endpoint (default `http://127.0.0.1:9222`), `--target <match>` picks each check's
page target by a substring of its title, and `--range <days>` sets the event range (default `14`).

- **Exit 0** — both checks passed. An unseeded burner calendar and an inbox with nothing unread both
  pass with skips, so seed the four scenarios below and leave unread mail in the burner inbox before
  reading a pass as coverage.
- **Exit 1** — a check failed, a feed answer was not the feed, or the calendar answer was not JSON.
  Compare the reported check with the app's parser.
- **Exit 2** — neither check failed, but one never reached a signed-in page: `auth-expired`,
  `cdp-unreachable`, `cdp-socket`, `no-calendar-target` or `no-mail-target`. A failure in either
  check outranks a check that never ran.

"Run the driver" in [`canary-box.md`](../../../docs/developer-guidelines/canary-box.md) lists every
reason and its exit code. "Start and stop", "First-time burner sign-in" and "Re-authenticating" in
that document are the procedure for the container: start it, sign in once over its web VNC with the
calendar and mail tabs open, and sign in again there when a run exits 2 with `auth-expired` or
reports that the browser has no calendar or mail page open. Neither the driver nor the container
signs in.

## Give the calendar canary something to read

Everything below is needed:

- **The core and Magical built**, because the decoder is loaded from the package build:

  ```bash
  pnpm --filter @magic-apps/core run build
  pnpm --filter magical run build
  ```

- **Magical running in demo mode, with its debug port.** Start it by running the executable directly,
  **not** `open -a … --args`:

  ```bash
  nohup /Applications/Magical.app/Contents/MacOS/Magical --demo --debug-port=9223 >/tmp/magical-demo.log 2>&1 &
  ```

  `--demo` resolves userData to `Magical-demo` and isolates the run from the App Group and your real
  accounts.

- **A signed-in test account.** If the window shows Google's login screen rather than a calendar
  grid, sign into your dedicated test account once. The canary uses the existing session cookies
  held in Chromium's cookie jar.

## Seed the calendar coverage scenarios

An empty calendar tests only the envelope. Rather than testing edge cases piecemeal, four compound
benchmark events provide broad coverage across every wire dimension, clock encoding, and lifecycle
mutation.

> [!TIP]
> **Using a personal account MCP token**: If your Google Workspace MCP server is authenticated
> to your personal account rather than the test account, create the benchmark events on your
> personal calendar and include the test account in `attendees` (e.g. `attendees: [{ "email": "test-account@gmail.com" }]`),
> specifying `sendUpdates: "none"` to suppress email notices. Google delivers the invitation directly
> to the test account's calendar without emailing anyone.

```plain text
┌────────────────────────────────────────────────────────────────────────┐
│                        BROAD COVERAGE MATRIX                           │
├──────────────────────┬─────────────────────────────────────────────────┤
│ Benchmark Scenario   │ Feed Schema & Fields Exercised                  │
├──────────────────────┼─────────────────────────────────────────────────┤
│ 1. Evolving Series   │ RRULE, instances, EXDATE, _R anchors, tombstones│
│ 2. Video Meeting     │ Meet links, guest list, RSVP, reminder override │
│ 3. All-Day Milestone │ Midnight UTC timestamp encoding, day boundaries │
│ 4. Special Event     │ Event kinds (Focus/OOO), color labels           │
└──────────────────────┴─────────────────────────────────────────────────┘
```

### Evolving series (recurrence and lifecycle mutations)

Exercises the full recurrence lifecycle, including series masters, materialized instances,
exclusions, duplicate anchor delivery, and tombstone filtering:

1. **Create the base series** with occurrence limit via Google Workspace MCP `create_event`:

   ```json
   {
     "calendarId": "primary",
     "summary": "[Magical Canary] Weekly Team Sync",
     "start": "2026-10-05T09:00:00Z",
     "end": "2026-10-05T09:30:00Z",
     "recurrence": ["RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=10"]
   }
   ```

2. **Rename the series ("All future events")**:
   Use `update_event` to change `summary` to `"[Magical Canary] Active Team Sync"` with `sendUpdates: "all"`.
   _Verification effect_: The master remains frozen at the original title while materialized instances carry the new title.
3. **Move one occurrence ("This event only")**:
   Shift one instance forward by 2 hours via `update_event`.
   _Verification effect_: Master rule gains `EXDATE:`. The moved instance keeps the slot UTC in its ID while start time (`[35]`) shifts. Also generates dual-delivered `_R` anchor.
4. **Delete one occurrence ("This event only")**:
   Delete an instance via `delete_event`.
   _Verification effect_: Generates a cancelled tuple with `IDX.status === 2` (tombstone).

### Multi-attendee video meeting (collaboration and entry points)

Exercises attendee guest lists, RSVP status codes, conference entry points, and custom reminder
overrides. Create a single compound meeting via `create_event`:

```json
{
  "calendarId": "primary",
  "summary": "[Magical Canary] Product Review & Planning",
  "description": "Agenda and video conference entry points",
  "location": "Virtual / Room B",
  "start": "2026-10-06T14:00:00Z",
  "end": "2026-10-06T15:00:00Z",
  "attendees": [{ "email": "test-attendee@example.com" }],
  "conferenceData": {
    "createRequest": {
      "requestId": "canary-meet-002",
      "conferenceSolutionKey": { "type": "hangoutsMeet" }
    }
  },
  "reminders": {
    "useDefault": false,
    "overrides": [
      { "method": "popup", "minutes": 15 },
      { "method": "popup", "minutes": 5 }
    ]
  }
}
```

_Verification effect_: Populates `IDX.attendees` (20), `IDX.meetUrl` (45), `IDX.conference` (57), `IDX.reminders` (33),
`IDX.location` (7), and `IDX.description` (64).

### All-day milestone (UTC clock encodings)

Exercises midnight UTC date encoding versus local timezone readers. Create an all-day entry via
`create_event`:

```json
{
  "calendarId": "primary",
  "summary": "[Magical Canary] Sprint Release Milestone",
  "start": "2026-10-08",
  "end": "2026-10-09"
}
```

_Verification effect_: Validates Format 1 timestamp array (`[epochMs]`) without timezone string, asserting correct UTC date walking.

### Special event kinds (event types and color overrides)

Exercises non-default event types and custom color labels. Create a Focus Time or Out of Office
block via `create_event`:

```json
{
  "calendarId": "primary",
  "summary": "[Magical Canary] Focus Time Block",
  "start": "2026-10-07T15:00:00Z",
  "end": "2026-10-07T17:00:00Z",
  "eventType": "focusTime"
}
```

_Verification effect_: Populates non-zero `IDX.eventType` (82), asserting proper glyph assignment and primary calendar folding.

> **Wait for the grid to update**: After seeding events via MCP, wait 5–10 seconds for Google Calendar's
> live web client to poll and receive the new entries before running the canary.

## Run the calendar canary

```bash
node tools/wire-canary.mjs
```

`--port` overrides the default (`9223`), `--target <string>` picks the page target by a substring of
its title when several views are open, and `--range <days>` sets the event range (default `14`). The
title is matched and never printed.

## Read the calendar result

- **pass** — Envelope, anti-XSSI guard, sync token, calendar blocks, pinned indices (ID, status, timestamps, summary, recurrence, event type), and the production decoder all succeed.
- **Coverage: [Feature]** — Shows which feed capabilities were observed in the polled window:
  - `Coverage: Recur (COUNT)` — Series with occurrence count limits
  - `Coverage: Recur (UNTIL)` — Series with explicit end dates
  - `Coverage: Recur Instances` — Materialized and exception occurrences folded
  - `Coverage: EXDATE Rules` — Recurrence exclusions and moved occurrences
  - `Coverage: Tombstones` — Cancelled occurrences decoded with `isCancelled: true`
  - `Coverage: Video Conf` — Google Meet conference links
  - `Coverage: Attendees` — Multi-attendee guest lists and RSVP statuses
  - `Coverage: All-Day` — UTC midnight date bounds
  - `Coverage: Special Kinds` — Non-default event types (Focus Time, Out of Office, Working Location)
  - `Coverage: Reminders` — Custom notification lead time overrides
- **fail** — An expected index moved, a timestamp format changed, or the decoder threw `CalendarDecodeError`.
  Compare the reported index error with the live payload structure and update `IDX` in `apps/magical/src/calendar-decoder.ts`.
- **[AUTH EXPIRED]** — HTTP 401 or sign-in page returned. Sign into the test account in the demo window and re-run.

The driver exits 0 on a pass, 1 on a failed check and 2 when the run never reached a signed-in page.

## Tear down the seeded events

After verifying the canary, clean up all seeded test events using the Google Workspace MCP tools:

1. Call `list_events` with `q: "[Magical Canary]"`.
2. Call `delete_event` for each matching `eventId`.
3. Confirm no `[Magical Canary]` entries remain on the test calendar.

## What the checks cannot do

- **They cannot test the app's own plumbing.** Both checks read a feed and run a parser. They do not
  exercise the partition's session fetch, `observeSyncState` and `observeCalendarIds` in
  `calendar-sync-state.ts` and `calendar-identity.ts`, which watch a partition's requests through
  `webRequest` to learn the account and its sync state, or the Atom poller's `atom-state` file and
  scheduling. The running app and the unit tests cover those.
- **Neither check signs in.** Both attach to a page a person has already signed in, and report an
  expired session rather than authenticating.
- **They cannot run on hosted GitHub Actions runners.** Both feeds need an active signed-in browser
  session and cannot be fetched from an unauthenticated cloud runner.
- **They are not PR merge gates.** Google can change a feed independently of any commit, so run them
  when verifying sync health, after changing a parser, or on a schedule.
