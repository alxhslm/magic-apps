---
name: running-the-canaries
description: Check that Google's live responses still pass each app's parsing logic. Use when verifying how an app parses Google's answers, after changing a parser, or when a response is suspected of drift.
---

# Running the canaries

[`docs/developer-guidelines/canaries.md`](../../../docs/developer-guidelines/canaries.md) is the
reference: it says what the canaries are for, how a check works, what a failed or skipped row means,
the exit codes, the privacy properties that hold for every run, and what the checks cannot cover.
Each check module in `tools/canary/checks/` states what it verifies. This skill is the procedure.

## Unit tests

```bash
pnpm exec vitest run tools/canary/checks/calendar-sync.test.mjs
pnpm exec vitest run tools/canary/checks/gmail-atom.test.mjs
```

`pnpm run test` runs both with the rest of the suite.

## Magimail: the Gmail Atom check

The check reads the feed through Magimail's production poller, loaded from
`apps/magimail/dist/atom-poller.js`, so build the app first:

```bash
pnpm --filter magimail run build
```

It has no app driver here. It takes a page already open on `mail.google.com`: a driver calls
`createAtomTransport` from `tools/canary/checks/gmail-atom.mjs` to reach the feed over CDP from that page
and hands it to `runAtomCanary`, which returns `{ exitCode, checks, reason }` for the driver to
report.

## Magical: run the calendar check against a running Magical

Everything in this section is needed for the app driver:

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
  held in Chromium's cookie jar. A run that reports `[AUTH EXPIRED]` needs the same sign-in.

### Seed the coverage scenarios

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

### Run it

```bash
node tools/wire-canary.mjs
```

`--port` overrides the default (`9223`), `--target <string>` picks the page target by a substring of
its title when several views are open, and `--range <days>` sets the event range (default `14`). The
title is matched and never printed.

### Read the result

- **pass** — every row reported `pass`. The check module's header comment states what its rows
  pin.
- **Coverage: …** — the feed feature was present in the polled window. A `skip` says the window held
  none of it; the scenarios above turn those rows into passes.
- **fail** — an expected index moved, a timestamp format changed, or the decoder threw
  `CalendarDecodeError`. Compare the reported row with the live payload and update the app's parser.
- **\[AUTH EXPIRED\]** — HTTP 401 or a sign-in page returned. Sign into the test account in the demo
  window and re-run.

The driver exits 0 on a pass, 1 on a failed check and 2 when the run never reached a signed-in page.

### Tear down the seeded events

After verifying the canary, clean up all seeded test events using the Google Workspace MCP tools:

1. Call `list_events` with `q: "[Magical Canary]"`.
2. Call `delete_event` for each matching `eventId`.
3. Confirm no `[Magical Canary]` entries remain on the test calendar.
