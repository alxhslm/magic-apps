---
name: running-the-canaries
description: Check that Google's live responses still pass each app's parsing logic. Use when verifying how an app parses Google's answers, after changing a parser, or when a response is suspected of drift.
---

# Running the canaries

The canaries hand Google's live responses to the logic the apps ship, and hand the live pages the
stylesheets the apps inject. Seven checks read the feeds (five calendar, two mail), and two read the
injected stylesheets:

- `tools/canary/calendar-sync.mjs` reads the calendar sync feed against
  [`calendar-decoder.ts`](../../../apps/magical/src/calendar-decoder.ts).
- `tools/canary/calendar-poller.mjs` drives Magical's own `CalendarPoller` against
  [`calendar-poller.ts`](../../../apps/magical/src/calendar-poller.ts), so the body the app sends is
  the body Google answers.
- `tools/canary/calendar-recurrence.mjs` drives
  [`calendar-recurrence.ts`](../../../apps/magical/src/calendar-recurrence.ts) over the decoded live
  payload.
- `tools/canary/calendar-invites.mjs` reads the conference link, guest list, answer and `eid` of
  whatever events the window holds.
- `tools/canary/calendar-tasks.mjs` drives Magical's `TasksPoller` against the Tasks Sync RPC.
- `tools/canary/gmail-atom.mjs` reads `/mail/feed/atom` against
  [`atom-poller.ts`](../../../apps/magimail/src/atom-poller.ts).
- `tools/canary/gmail-categories.mjs` reads the category sub-feeds and runs the production
  classifier over them.
- `tools/canary/magimail-css.mjs` injects
  [`css.ts`](../../../apps/magimail/src/css.ts)'s composed sheet into the signed-in Gmail page and
  checks the computed styles it sets, plus crops of stable regions against baselines outside the
  repo.
- `tools/canary/magical-css.mjs` does the same with
  [`calendar-css.ts`](../../../apps/magical/src/calendar-css.ts) on the signed-in Calendar page.

Every module runs in plain Node. Each loads its app's production module from the app's build with
Electron stubbed and takes a transport that fetches from a signed-in page, so a driver can run the
same checks with the app not running. Static unit test fixtures verify decoder logic against saved
snapshots, but only a live run against current feeds confirms the apps' parsers remain up to date.

## What each check verifies

### Magical: calendar sync

The check asks a signed-in `calendar.google.com` page for the sync feed (`sync.prefetcheventrange`)
and reads the answer with Magical's production decoder, loaded from
`apps/magical/dist/calendar-decoder.js`. It checks the envelope, the anti-XSSI guard, the sync
token, the calendar blocks, the pinned indices (ID, status, timestamps, summary, recurrence, event
type) and the decoder's own parse, and it prints a `Coverage:` row for each feed feature the polled
window exercised.

Magical's app driver is `tools/wire-canary.mjs`; the Magical section below covers its setup, seeding
and output. Running the checks on the canary box below runs the same wire check with no app at all.

### Magical: the poller's own request

The sync check sends the canary's own body. This one drives an actual `CalendarPoller` from
`apps/magical/dist/calendar-poller.js` with a fetch that runs inside the signed-in calendar page, so
what Google answers is the request the app sends: its own client build label, its own capability
block, and the calendars the page names as subscribed.

It reads back what the poller put in the body (how many calendars, the client label, and whether the
occurrence-schedule flag at client flags `[6]` is still `1`), checks that the poller's own
`secondarycalendars` answer still parses with `parseSecondaryCalendarIds`, and checks that
`poller.events()` resolved with the production decoder rather than throwing. The poller is driven
without the account's address, so nothing here reads it. A signed-out session, an administrator's
block and a request that never reached Google are reported as `auth-expired`, `restricted` and
`transport-error` rather than as a verdict on the wire format.

### Magical: recurrence expansion

This check hands the decoded live payload to `expandRecurringEvents` from
`apps/magical/dist/calendar-recurrence.js`, with the same window the feed was asked for. It checks
that the expander runs, that every event it emits has an id, two instants in order and falls inside
the window, that a standalone event comes through unchanged, that every occurrence of a series sits
at a slot the wire's own schedule listed or is one of the wire's materialised occurrences, and that
an occurrence an `EXDATE` rule excludes is not emitted.

A window with no recurring series in it skips the series, slot and exclusion rows and says so; the
expander still runs over what the feed holds, so its pass-through is exercised either way. Seed a
series with the scenarios below to turn those rows into passes.

### Magical: invitations and links

This check reads the shapes an invitation arrives in, from whatever events the window holds:

- **Conference Links** — every `conferenceUrl`, unwrapped with `unwrapRedirectors`, is a URL on
  `https`.
- **Invitations** — every guest row carries an address and a response status the app knows, and the
  account's own answer reads as one of the four statuses or `notInvited`.
- **Event Links** — every `eid` the events' web URLs carry is well formed: an event id and a
  calendar id in its two halves.

Each of the three skips when the window carries nothing of that shape, naming what to seed, rather
than counting an empty window as coverage.

### Magical: Google Tasks

This check drives `TasksPoller` from `apps/magical/dist/tasks-poller.js` with its request made inside
the signed-in calendar page. The RPC needs a `SAPISIDHASH` signed over the session's `SAPISID`
cookie, the account's Gaia ID and the page's public API key, and needs the request made from the
`calendar.google.com` origin with that origin's cookies; the page's own `fetch` gives all of that.

It checks the headers the poller built (a `SAPISIDHASH` authorization, the calendar `Origin`, the
account index, a user agent and the protobuf content type), that the page carried an API key and the
request sent it, and that Google answered the signed request and the production decoder read the
answer. A `401` is `auth-expired`, a refusal or a rate limit keeps its own reason, and the tasks,
bindings and recurring-occurrence rows skip when the account holds none.

The cookie value is the account's session. It is read with `Storage.getCookies` over CDP into a
local variable, handed to the one request that signs with it, and never printed, written to disk or
put in an error message. The Gaia ID and API key are read inside the page, so `initialdata` and the
account's address never enter the Node process.

### Magimail: Gmail Atom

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

A driver supplies a page already open on `mail.google.com`: `createAtomTransport` reaches the feed
over CDP from that page, and `runAtomCanary` returns `{ exitCode, checks, reason }` for the driver to
report. `tools/canary-box/run.mjs` is that driver on the canary box.

### Magimail: category sub-feeds

The Atom feed carries no label per entry, so Magimail files each entry by which category sub-feed
names it; anything in none of them is primary. This check asks the signed-in mail page for the main
feed and for each sub-feed the poller reads — the addresses `categoryFeedUrl` in
`apps/magimail/dist/atom-poller.js` returns for `LOOKUP_CATEGORIES` — reads them all with the
production `parseAtomXml`, and runs `resolveMessageCategory` over the two sets.

It checks that every sub-feed answered with a readable `fullcount` at least as large as its entry
count, that every sub-feed entry resolves a message id and its Gmail URL form, and that a message a
sub-feed lists resolves to that sub-feed's category while the rest resolve to primary. Each
category row skips when the inbox holds no unread mail in it, naming the sub-feed path, and the
classification row skips when a sub-feed failed to answer, because that is also when the poller
withholds classification.

### Magimail: injected stylesheet

The check loads Magimail's production composition out of `apps/magimail/dist/css.js`, with Electron
stubbed, and injects it into the signed-in Gmail page for each pass, removing it again afterwards.
It runs at a fixed viewport with an emulated colour scheme and switches transitions and animations
off while the sheet is in, because the container's page is a tab that may be hidden and a hidden
tab never advances a transition. The three passes are the light base sheet, the dark sheet, and the
light sheet with the ad and companion-sidebar hiding on.

Each row owns one rule group, so a failure names the rule that stopped matching:

- **Vibrancy containers**: `html`, `body`, `#loading`, the navigation sidebar, the header and its
  direct rows, and the companion strip, tab list and tabs have a transparent background.
- **Apps launcher** and **Download banners**: `#gbwa` is `display: none`, and a download alert on
  the page is hidden. The banner row skips when the page shows no alert.
- **Local panels opaque**: each dialog, Quick settings dropdown and open companion panel present
  keeps `#ffffff`. It skips when none is on the page, because opening one needs a click.
- **Scrollbars**: the scrollbar is 8px wide, its track transparent and its thumb grey.
- **Category fold**: skipped, because the preload marks the rows and the container runs no
  preload.
- **Dark inversion**: `html` carries the production invert chain and `color-scheme: dark`, and
  `body` is not filtered.
- **Counter-inverted media**: every image that is not a cleardot sprite carries the production
  restore filter, and every cleardot sprite skips it.
- **Monochrome icons**, **Chrome text**, **Chrome icons**, **Companion tab icons** and **Ask Gemini
  button**: inline svgs that are monochrome keep `filter: none`; sidebar and header text is
  `#1a1a1a`; header and navigation svgs keep `filter: none`; the built-in companion tab icons are
  counter-inverted while the add-on glyph is not; the Ask Gemini button keeps the restore filter.
  The Gemini row skips when the button is not in the header.
- **Gmail lockup**: the lockup image is clipped to the icon portion and counter-inverted, its anchor
  is `position: relative`, and the `::after` wordmark overlay is absolute with its own clip and no
  filter.
- **Subframe inversion** and **Subframe light resets**: the subframe sheet is injected into a live
  Google child frame and the elements it styles keep the restore filter in dark mode and `filter:
none` in light mode. Both rows skip when no child frame carries anything the sheet styles.
- **Light resets**: the light sheet clears the filters, the lockup clip and overlay, and sets
  `color-scheme: light` and `color: inherit` on the chrome text.
- **Ad rows visible** and **Ad row hidden**: the ad rule hides no inbox row without an ad marker; a
  row that does carry one is hidden. The second row skips when the page holds no ad row.
- **Companion sidebar hidden**: the companion strip, its wrapper and the side-panel toggle are
  `display: none`, the main region stays visible, and a loaded companion panel holding an iframe
  would stay visible.
- **Baseline crops**: the Gmail lockup under the light and dark sheets and the companion icon strip
  under the dark sheet are compared byte for byte with the baselines.

### Magical: injected stylesheet

The check loads `apps/magical/dist/calendar-css.js`, injects `getCalendarCss` into the signed-in
Calendar page at the same fixed viewport, and removes it afterwards. It runs the base sheet at 1280
wide, the rail and switcher hiding at 1024 wide (where the date heading has to truncate), and the
dark sheet last.

- **Apps launcher** and **Download banners**: `#gbwa` is hidden, and a Chrome or Play banner is
  hidden when the page carries one.
- **Banner layout**: the header's rows keep their `min-width: 0` and `max-width: 100%`, the
  branding cluster keeps `flex-grow: 0`, the middle container flexes, the nav cluster shrinks and
  hides its overflow, the Today and date-arrow group keeps `flex-shrink: 0`, the tools cluster and
  avatar container do not shrink, the avatar container keeps its 16px right padding, and the search
  boxes keep `min-width: 0` and can shrink.
- **Date heading**: at the narrow viewport the heading keeps a width and its text parts truncate
  with an ellipsis.
- **Companion rail hidden**: every element carrying `data-keeps-details-open` and no iframe is
  `display: none`, and the header, main region and grids stay visible.
- **Tasks switcher hidden**: the Calendar/Tasks switcher container is hidden while the companion
  rail's `tablist` stays visible.
- **Page not filtered**: neither `html` nor `body` carries a filter, so Google Calendar keeps its
  own palette. **Opaque panels**: each dialog, menu, listbox and settings region present keeps the
  `Canvas` colour, read off a temporary element with `background-color: Canvas`, and the row skips
  when the page carries none.
- **Side-panel inversion**: a companion panel holding an iframe carries the production invert
  filter, skipped when the panel is not open or the Tasks route is selected.
- **Transparency rules**: reported as skipped and excluded, because the container's Chromium has no
  AppKit vibrancy for the page to show through.
- **Event editor header** and **Full-screen Tasks subframe**: skip until the editor or the Tasks
  embed is open.
- **Baseline crops**: the Today and date-arrow controls are compared byte for byte with their
  baseline.

## Privacy

Every check evaluates feed data **strictly in memory**:

- **Zero disk writes and no caching.** No feed answer or parsed record is saved to disk or to a
  fixture, and the payload is discarded once it has been read.
- **No content in the output.** Nothing prints an event title, summary, description, attendee
  address or meeting link, nor a message subject, sender, snippet or address. Only counts, array
  lengths, index positions, data types and field names are printed.
- **No page titles either.** Google puts the signed-in account's address in a page target's title,
  so a run names a page by its URL host, and `--target` matches a title without printing it.
- **The session cookie stays in a variable.** The Tasks check reads `SAPISID` over CDP to sign its
  one request and never prints it, writes it, or puts it in an error message. The Gaia ID and API
  key are read inside the page, so `initialdata` and the account's address never reach Node.
- **A test account only.** Run against a dedicated test account, never a primary personal profile.
  The Browserless profile holds that account's cookies, so it is as sensitive as the container's
  volume: it is never exported, committed or copied to another account.
- **The Browserless token never prints.** The driver reads it from `BROWSERLESS_TOKEN`, keeps it in
  the connection URL inside `tools/canary-box/browserless.mjs`, and redacts it from every line it
  prints, on a box run as well as a cloud one. Nothing in the workflow puts it on a command line.
- **No baseline in the repo.** The stylesheet checks' crops and baselines live outside the repo,
  on the box's own path, and are never committed or printed. They hold the Gmail lockup, the
  companion icon strip and the Today controls, never a message, timestamp, unread count or avatar.
  The `RECORDED` note beside them carries dates and descriptions, never the account's address.

## Unit tests

```bash
pnpm exec vitest run tools/canary/calendar-sync.test.mjs
pnpm exec vitest run tools/canary/calendar-poller.test.mjs
pnpm exec vitest run tools/canary/calendar-recurrence.test.mjs
pnpm exec vitest run tools/canary/calendar-invites.test.mjs
pnpm exec vitest run tools/canary/calendar-tasks.test.mjs
pnpm exec vitest run tools/canary/gmail-atom.test.mjs
pnpm exec vitest run tools/canary/gmail-categories.test.mjs
pnpm exec vitest run tools/canary/css-visual.test.mjs
pnpm exec vitest run tools/canary/magimail-css.test.mjs
pnpm exec vitest run tools/canary/magical-css.test.mjs
pnpm exec vitest run tools/canary-box/run.test.mjs
pnpm exec vitest run tools/canary-box/browserless.test.mjs
```

`pnpm run test` runs them all with the rest of the suite.

## Running every check on the weekly cloud run

`.github/workflows/canary.yml` runs the seven feed checks every Monday at 06:17 UTC, and on
`workflow_dispatch`, against a Browserless cloud browser instead of the box. It never runs on a
pull request. It builds the core and both apps, then runs:

```bash
node tools/canary-box/run.mjs --cloud --cloud-profile canary --open-pages --skip-css
```

with `BROWSERLESS_TOKEN` in the environment. `--cloud` opens one Browserless session per run,
`--cloud-profile` restores the authenticated profile holding the burner's signed-in state, and
`--open-pages` creates the calendar and mail pages in that session because a fresh cloud browser has
no tabs. `--skip-css` leaves the two stylesheet checks out, since their crops compare against
baselines recorded on one machine's Chromium. The driver writes its output into the job summary, and
the step fails on exit 1 and on exit 2 alike; the summary says which, and for an exit 2 auth reason
it names the step that answers it: sign in locally as the burner and run
`browserless profile refresh --name canary`. A run that hits the free plan's 2-minute session cap
reports `cloud-session-closed`.

To run it by hand, or against the same profile locally, export the token from your Browserless
account and pass the same flags. `docs/developer-guidelines/canary-box.md` "Cloud browser" covers the
secret, the profile and the re-authentication steps. The Docker container below stays the local and
fallback path, and it is the only one that runs the stylesheet checks.

## Running every check on the canary box

On a headless Linux box every check runs without the app at all. `node tools/canary-box/run.mjs`
drives a persistent Chromium container holding a burner account's session over CDP and runs the
checks in one pass: the calendar wire check, the poller, the recurrence expander, the invitation
shapes and the Tasks read against the container's calendar page, the Atom feed and the category
sub-feeds against its mail page, then the two injected-stylesheet checks. Each check loads its
production module from the app's build, so build the core and both apps first:

```bash
pnpm --filter @magic-apps/core run build
pnpm --filter magical run build
pnpm --filter magimail run build
node tools/canary-box/run.mjs
```

The driver prints each check's table, then a closing line counting what every check ran and skipped,
a line of the same counts per check, and the combined outcome. `--endpoint <url>` points at another
CDP endpoint (default `http://127.0.0.1:9222`), `--target <match>` picks each check's page target by
a substring of its title, `--range <days>` sets the event range (default `14`), and
`--css-baseline-dir <path>` says where the visual baselines live (default
`/var/lib/canary-box/css-baseline`).

The stylesheet checks compare cropped regions with baselines kept outside the repo, at
`/var/lib/canary-box/css-baseline` by default. They never write one while checking. Record or adopt
them deliberately, after leaving unread mail and a seeded calendar in the container:

```bash
mkdir -p /var/lib/canary-box/css-baseline
node tools/canary-box/run.mjs --record-css-baseline   # records every crop with no baseline yet
node tools/canary-box/run.mjs --record-css-baseline --adopt-css-baseline   # replaces existing ones
```

`--record-css-baseline` refuses to replace a baseline that already exists, and `--adopt-css-baseline`
without it is refused as an argument. Open both images before adopting: look at the baseline, look at
the fresh render, and only then record the new one. On a difference while checking, the fresh crop is
written beside the baseline as `<name>.now.png` so you can look at both; the baseline itself is never
replaced. A Chromium image bump, a different viewport, or a person leaving the container in a
different page state is a reason to re-adopt, not drift in the app.

- **Exit 0** — every check passed. An unseeded burner calendar and an inbox with nothing unread both
  pass with skips, so seed the four scenarios below and leave unread mail in the burner inbox before
  reading a pass as coverage. A recurring series turns the expander's series, slot and exclusion
  rows into passes; a video meeting or an invitation turns the conference and RSVP rows into
  passes; unread mail in a category turns that category's row into a pass. The stylesheet checks
  skip a rule whose element needs a click or a preload (an open panel, an ad row, an Ask Gemini
  button, the event editor, the category fold).
- **Exit 1** — a check failed, a feed answer was not the feed, the calendar answer was not JSON, or
  a stylesheet rule failed (`drift`) or a baseline was refused (`record-refused`). Compare the
  reported check with the app's source named beside it.
- **Exit 2** — no check failed, but one never reached a signed-in page: `auth-expired`, `restricted`,
  `rate-limited`, `transport-error`, `cdp-unreachable`, `cdp-socket`, `cloud-session-closed`,
  `no-calendar-target`, `no-mail-target`, `page-not-ready` or `baseline-missing`. A missing baseline
  is not judged, not drift and not a pass. A failure in any check outranks a check that never ran.

"Run the driver" in [`canary-box.md`](../../../docs/developer-guidelines/canary-box.md) lists every
reason and its exit code; each reason's next step is the one for the browser the run used, so the
box and `--cloud` answer the same failure differently. "Cloud browser" there is the procedure for
the weekly run. "Start and stop", "First-time burner sign-in" and "Re-authenticating" in
that document are the procedure for the container: start it, sign in once over its web VNC with the
calendar and mail tabs open, and sign in again there when a run exits 2 with `auth-expired` or
reports that the browser has no calendar or mail page open. Neither the driver nor the container
signs in.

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
  held in Chromium's cookie jar.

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

### Tear down the seeded events

After verifying the canary, clean up all seeded test events using the Google Workspace MCP tools:

1. Call `list_events` with `q: "[Magical Canary]"`.
2. Call `delete_event` for each matching `eventId`.
3. Confirm no `[Magical Canary]` entries remain on the test calendar.

## What the checks cannot do

- **They cannot test the app's own plumbing.** The checks read feeds and drive the production
  modules, with their requests made by the page's own `fetch` rather than by the partition's session
  fetch. They do not exercise `observeSyncState` and `observeCalendarIds` in
  `calendar-sync-state.ts` and `calendar-identity.ts`, which watch a partition's requests through
  `webRequest` to learn the account and its sync state, the pollers' scheduling and pause
  bookkeeping, or the Atom poller's `atom-state` file. The running app and the unit tests cover
  those.
- **They cannot judge what the burner account holds nothing of.** A window with no recurring series,
  no invitation, no conference link, no task and no unread mail in a category skips those rows, and
  the Tasks read of an account with no tasks cannot exercise the decoder beyond an empty answer.
  Seed the account before reading a pass as coverage.
- **The stylesheet checks cannot see AppKit vibrancy or drive the page.** Magical's transparency
  rules are excluded and reported as skipped; Magimail's are checked only as computed
  `background-color`. Rules whose elements need a click (a dialog, an open companion panel, an ad
  row, the Ask Gemini button, the event editor, the full-screen Tasks embed) skip until the page
  carries them, because the checks do not click or resolve DOM action hooks. Magimail's category
  fold skips because the preload marks its rows and the container runs no preload. Their crops are
  a property of the box's pinned Chromium and fixed viewport, so a baseline is per box and lives
  outside the repo.
- **None of them signs in.** They attach to a page a person has already signed in, and report an
  expired session rather than authenticating.
- **A cloud run cannot judge the stylesheets.** Every feed needs an active signed-in browser session,
  so the weekly workflow reaches one by restoring the burner's session into a Browserless profile
  rather than by signing in on the runner. The crops still need the box's own Chromium and viewport,
  so the cloud run skips the two stylesheet checks and reports them as skipped.
- **They are not PR merge gates.** Google can change a feed independently of any commit, so run them
  when verifying sync health, after changing a parser, or on a schedule.
