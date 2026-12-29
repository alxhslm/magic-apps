---
name: running-the-canaries
description: Check that Google's live responses still pass each app's parsing logic. Use when verifying how an app parses Google's answers, after changing a parser, or when a response is suspected of drift.
---

# Running the canaries

[`docs/developer-guidelines/canaries.md`](../../../docs/developer-guidelines/canaries.md) is the
reference: what each check verifies, what a failed or skipped row means, the driver's flags, the
Browserless profile and its token, the exit codes, and the privacy properties that hold for every
run. This skill is the procedure.

## Unit tests

```bash
pnpm exec vitest run tools/canary/checks/calendar-sync.test.mjs
pnpm exec vitest run tools/canary/checks/calendar-poller.test.mjs
pnpm exec vitest run tools/canary/checks/calendar-recurrence.test.mjs
pnpm exec vitest run tools/canary/checks/calendar-invites.test.mjs
pnpm exec vitest run tools/canary/checks/calendar-tasks.test.mjs
pnpm exec vitest run tools/canary/checks/gmail-atom.test.mjs
pnpm exec vitest run tools/canary/checks/gmail-categories.test.mjs
pnpm exec vitest run tools/canary/checks/css-visual.test.mjs
pnpm exec vitest run tools/canary/checks/magimail-css.test.mjs
pnpm exec vitest run tools/canary/checks/magical-css.test.mjs
pnpm exec vitest run tools/canary/run.test.mjs
pnpm exec vitest run tools/canary/browserless.test.mjs
pnpm exec vitest run tools/canary/local-browser.test.mjs
```

`pnpm run test` runs them all with the rest of the suite.

## Run every check against a signed-in browser

Each check loads its app's production parser from that app's build, so build the core and both apps
first:

```bash
pnpm --filter @magic-apps/core run build
pnpm --filter magical run build
pnpm --filter magimail run build
```

The weekly run, and any run by hand, uses a Browserless cloud session:

```bash
export BROWSERLESS_TOKEN=…
node tools/canary/run.mjs --cloud --cloud-profile magic-apps --open-pages --skip-css
```

`--cloud` opens one session per run, `--cloud-profile` restores the authenticated profile holding
the burner's signed-in state, and `--open-pages` opens whichever of the calendar and mail pages the
browser lacks, which a fresh cloud session lacks both of. `--skip-css` leaves the two stylesheet
checks out, since their baselines live on one machine and are never committed.

To run the same checks against a Chrome on this machine, start it on its own profile directory, sign
in as the burner at both pages, then point the driver at its port:

```bash
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --remote-debugging-port=9222 --user-data-dir="$HOME/.canary-chrome"
# sign in at https://calendar.google.com/ and https://mail.google.com/ in that window
node tools/canary/run.mjs --endpoint http://127.0.0.1:9222 --open-pages
```

Chrome ignores `--remote-debugging-port` on its default profile, so the `--user-data-dir` is
required, and that directory holds the burner's cookies. `--open-pages` opens any page the browser
is not already showing; leave both pages open and it opens nothing. `canaries.md` § Local browser
has the Linux command and the sign-in detail.

The two stylesheet checks compare crops with baselines kept at `/var/lib/canary/css-baseline` on
this machine. A run there without them exits 2 with `baseline-missing`; record them once, on purpose,
after looking at the page:

```bash
mkdir -p /var/lib/canary/css-baseline
node tools/canary/run.mjs --record-css-baseline
node tools/canary/run.mjs --record-css-baseline --adopt-css-baseline   # replaces an existing one
```

`canaries.md` § Stylesheet baselines covers what a crop holds, why a baseline is a property of one
machine, and what to check before adopting a new one.

Each check prints its table, and the closing lines carry the combined outcome. `--endpoint`,
`--target` and `--range` are in `canaries.md` § Running the driver; § Exit codes lists what each
code and reason means, and § Cloud browser covers the weekly workflow, the token, the profile and
the vendor's session limits.

Neither the driver nor the profile signs in. A run that exits 2 with `auth-expired` needs the
burner signed in again: in the local browser, sign in at the calendar and mail pages; for a cloud
session, sign in locally as the burner and run `browserless profile refresh --name magic-apps`, as
`canaries.md` § Re-authenticating a cloud run describes.

Seed the scenarios below, leave unread mail in the burner inbox, and record the stylesheet baselines
before reading a pass as coverage. Every check that needs something names it in its skipped rows: a
recurring series for the expander's series and exclusion rows, a video meeting or an invitation for
the conference and RSVP rows, a task for the Tasks rows, and unread mail in a category for the
category rows.

## Magical: run the calendar check against a running Magical

Everything in this section is needed for the app driver, which checks a Magical you are running
rather than a browser the driver attached to:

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

- **pass** — every row reported `pass`. [`canaries.md`](../../../docs/developer-guidelines/canaries.md)
  § What each check verifies lists the rows and what each one pins.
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
