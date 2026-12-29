# Live canaries

The canaries hand Google's live responses to the logic the apps ship, and hand the live pages the
stylesheets the apps inject. Seven checks read the feeds: five against the calendar page and two
against the mail page. Two read the injected stylesheets, one per app. A change on Google's side
reaches this project as a failing check rather than as a bug report; unit test fixtures pin what the
parsers do with saved responses, and only a live run says the live responses still look like them.

```mermaid
flowchart LR
    W["GitHub Actions, weekly or dispatched"] -->|"wss://…/chromium?token&profile"| B["Browserless cloud browser"]
    B --> P["calendar.google.com and mail.google.com, opened by --open-pages"]
    H["tools/canary/run.mjs on your machine"] -->|"CDP, 127.0.0.1:9222"| L["local Chrome, signed in as the burner"]
    L --> Q["calendar.google.com and mail.google.com, opened by --open-pages"]
    P --> K["the checks in tools/canary/checks/"]
    Q --> K
    K --> R["one table per check and a combined outcome"]
```

| Check               | Module                                        | Asks for                                       | Measured against                                                          |
| :------------------ | :-------------------------------------------- | :--------------------------------------------- | :------------------------------------------------------------------------ |
| Calendar sync       | `tools/canary/checks/calendar-sync.mjs`       | the sync feed, `sync.prefetcheventrange`       | [`calendar-decoder.ts`](../../apps/magical/src/calendar-decoder.ts)       |
| Calendar poller     | `tools/canary/checks/calendar-poller.mjs`     | the poller's own request                       | [`calendar-poller.ts`](../../apps/magical/src/calendar-poller.ts)         |
| Recurrence          | `tools/canary/checks/calendar-recurrence.mjs` | the same sync feed                             | [`calendar-recurrence.ts`](../../apps/magical/src/calendar-recurrence.ts) |
| Invitations         | `tools/canary/checks/calendar-invites.mjs`    | the same sync feed                             | [`calendar-decoder.ts`](../../apps/magical/src/calendar-decoder.ts)       |
| Google Tasks        | `tools/canary/checks/calendar-tasks.mjs`      | the Tasks Sync RPC                             | [`tasks-decoder.ts`](../../apps/magical/src/tasks-decoder.ts)             |
| Gmail Atom          | `tools/canary/checks/gmail-atom.mjs`          | `/mail/feed/atom`                              | [`atom-poller.ts`](../../apps/magimail/src/atom-poller.ts)                |
| Gmail categories    | `tools/canary/checks/gmail-categories.mjs`    | the feed and each category sub-feed            | [`atom-poller.ts`](../../apps/magimail/src/atom-poller.ts)                |
| Gmail stylesheet    | `tools/canary/checks/magimail-css.mjs`        | computed styles and crops of the mail page     | [`css.ts`](../../apps/magimail/src/css.ts)                                |
| Calendar stylesheet | `tools/canary/checks/magical-css.mjs`         | computed styles and crops of the calendar page | [`calendar-css.ts`](../../apps/magical/src/calendar-css.ts)               |

The check modules and their unit tests live under `tools/canary/checks/`, and the driver that runs
them is `tools/canary/run.mjs`, beside the Browserless adapter in `tools/canary/browserless.mjs` and
the local browser's in `tools/canary/local-browser.mjs`. Each check runs in plain Node and loads its
app's production module from the build the app ships, with Electron stubbed, so a check needs no app
running. Magical's build carries `calendar-decoder.js`, `calendar-poller.js`,
`calendar-recurrence.js`, `tasks-poller.js`, `event-links.js` and `calendar-css.js`; Magimail's
carries `atom-poller.js` and `css.js`.

The driver runs every check against one signed-in browser: either a Browserless cloud session
restored from an authenticated profile holding the burner account's session, or a Chrome or Chromium
on this machine that it is pointed at with `--endpoint`. The weekly GitHub Actions workflow uses the
cloud session; a person runs the local one. Three checks read the calendar sync feed, and they share
one read of it, so they judge the same answer rather than three moments either side of a Google
change.

`tools/wire-canary.mjs` is the Magical-app driver for a running Magical, and the
[`running-the-canaries`](../../.agents/skills/running-the-canaries/SKILL.md) skill is the procedure
for running the checks and seeding a calendar. The DOM drift canary in `tools/dom-drift.mjs` is a
separate check over the apps' markup, covered in
[`dom-labels.md`](../shared/dom-labels.md#drift-canary).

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

### Calendar poller

The sync check sends the canary's own body. This one drives an actual `CalendarPoller` from
`apps/magical/dist/calendar-poller.js` with a fetch that runs inside the signed-in calendar page, so
what Google answers is the request the app sends: its own client build label, its own capability
block, and the calendars the page names as subscribed.

It reads back what the poller put in the body: how many calendars, the client label, and whether the
occurrence-schedule flag at client flags `[6]` is still `1`. It checks that the poller's own
`secondarycalendars` answer still parses with `parseSecondaryCalendarIds`, and that `poller.events()`
resolved with the production decoder rather than throwing. The poller is driven without the account's
address, so nothing here reads it. A signed-out session, an administrator's block and a request that
never reached Google are reported as `auth-expired`, `restricted` and `transport-error` rather than as
a verdict on the wire format.

### Recurrence expansion

The check hands the decoded live payload to `expandRecurringEvents` from
`apps/magical/dist/calendar-recurrence.js`, with the same window the feed was asked for. It checks
that the expander runs, that every event it emits has an id and two instants in order and falls
inside the window, that a standalone event comes through unchanged, that every occurrence of a series
sits at a slot the wire's own schedule listed or is one of the wire's materialised occurrences, and
that an occurrence an `EXDATE` rule excludes is not emitted.

A window with no recurring series in it skips the series, slot and exclusion rows and says so. The
expander still runs over what the feed holds, so its pass-through is exercised either way; a seeded
series turns those rows into passes.

### Invitations and links

The check reads the shapes an invitation arrives in, from whatever events the window holds:

- **Conference Links**: every `conferenceUrl`, unwrapped with `unwrapRedirectors`, is a URL on
  `https`.
- **Invitations**: every guest row carries an address and a response status the app knows, and the
  account's own answer reads as one of the four statuses or `notInvited`.
- **Event Links**: every `eid` the events' web URLs carry is well formed, an event id and a calendar
  id in its two halves.

Each of the three skips when the window carries nothing of that shape, naming what to seed, rather
than counting an empty window as coverage.

### Google Tasks

The check drives `TasksPoller` from `apps/magical/dist/tasks-poller.js` with its request made inside
the signed-in calendar page. The RPC needs a `SAPISIDHASH` signed over the session's `SAPISID`
cookie, the account's Gaia ID and the page's public API key, and needs the request made from the
`calendar.google.com` origin with that origin's cookies; the page's own `fetch` gives all of that.

It checks the headers the poller built (a `SAPISIDHASH` authorization, the calendar `Origin`, the
account index, a user agent and the protobuf content type), that the page carried an API key and the
request sent it, and that Google answered the signed request and the production decoder read the
answer. A `401` is `auth-expired`, a refusal or a rate limit keeps its own reason, and the tasks,
bindings and recurring-occurrence rows skip when the account holds none.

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

### Category sub-feeds

The Atom feed carries no label per entry, so Magimail files each entry by which category sub-feed
names it; anything in none of them is primary. This check asks the signed-in mail page for the main
feed and for each sub-feed the poller reads, the addresses `categoryFeedUrl` in
`apps/magimail/dist/atom-poller.js` returns for `LOOKUP_CATEGORIES`, reads them all with the
production `parseAtomXml`, and runs `resolveMessageCategory` over the two sets.

It checks that every sub-feed answered with a readable `fullcount` at least as large as its entry
count, that every sub-feed entry resolves a message id and its Gmail URL form, and that a message a
sub-feed lists resolves to that sub-feed's category while the rest resolve to primary. Each category
row skips when the inbox holds no unread mail in it, naming the sub-feed path, and the classification
row skips when a sub-feed failed to answer, because that is also when the poller withholds
classification.

### Gmail stylesheet

The check loads Magimail's production composition out of `apps/magimail/dist/css.js`, with Electron
stubbed, and injects it into the signed-in Gmail page for each pass, removing it again afterwards. It
runs at a fixed viewport with an emulated colour scheme and switches transitions and animations off
while the sheet is in, because a tab that may be hidden never advances a transition. The three passes
are the light base sheet, the dark sheet, and the light sheet with the ad and companion-sidebar hiding
on.

Each row owns one rule group, so a failure names the rule that stopped matching:

- **Vibrancy containers**: `html`, `body`, `#loading`, the navigation sidebar, the header and its
  direct rows, and the companion strip, tab list and tabs have a transparent background.
- **Apps launcher** and **Download banners**: `#gbwa` is `display: none`, and a download alert on
  the page is hidden. The banner row skips when the page shows no alert.
- **Local panels opaque**: each dialog, Quick settings dropdown and open companion panel present
  keeps `#ffffff`. It skips when none is on the page, because opening one needs a click.
- **Scrollbars**: the scrollbar is 8px wide, its track transparent and its thumb grey.
- **Category fold**: skipped, because the preload marks the rows and a browser the driver attached to
  runs no Magimail preload.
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

### Calendar stylesheet

The check loads `apps/magical/dist/calendar-css.js`, injects `getCalendarCss` into the signed-in
Calendar page at the same fixed viewport, and removes it afterwards. It runs the base sheet at 1280
wide, the rail and switcher hiding at 1024 wide, where the date heading has to truncate, and the dark
sheet last.

- **Apps launcher** and **Download banners**: `#gbwa` is hidden, and a Chrome or Play banner is
  hidden when the page carries one.
- **Banner layout**: the header's rows keep their `min-width: 0` and `max-width: 100%`, the branding
  cluster keeps `flex-grow: 0`, the middle container flexes, the nav cluster shrinks and hides its
  overflow, the Today and date-arrow group keeps `flex-shrink: 0`, the tools cluster and avatar
  container do not shrink, the avatar container keeps its 16px right padding, and the search boxes
  keep `min-width: 0` and can shrink.
- **Date heading**: at the narrow viewport the heading keeps a width and its text parts truncate with
  an ellipsis.
- **Companion rail hidden**: every element carrying `data-keeps-details-open` and no iframe is
  `display: none`, and the header, main region and grids stay visible.
- **Tasks switcher hidden**: the Calendar/Tasks switcher container is hidden while the companion
  rail's `tablist` stays visible.
- **Page not filtered**: neither `html` nor `body` carries a filter, so Google Calendar keeps its own
  palette. **Opaque panels**: each dialog, menu, listbox and settings region present keeps the
  `Canvas` colour, read off a temporary element with `background-color: Canvas`, and the row skips
  when the page carries none.
- **Side-panel inversion**: a companion panel holding an iframe carries the production invert filter,
  skipped when the panel is not open or the Tasks route is selected.
- **Transparency rules**: reported as skipped and excluded, because the browser the driver attached
  to has no AppKit vibrancy for the page to show through.
- **Event editor header** and **Full-screen Tasks subframe**: skip until the editor or the Tasks
  embed is open.
- **Baseline crops**: the Today and date-arrow controls are compared byte for byte with their
  baseline.

## What a failure means

A failed row says Google's answer no longer matches what the app's parser expects. The fix belongs in
the app, not in the canary, and the driver prints the source file beside the failing row:
`calendar-decoder.ts` for the sync feed and the invitation shapes, `calendar-poller.ts` for the
poller's own request, `calendar-recurrence.ts` for the expander, `tasks-decoder.ts` for the Tasks
feed, `atom-poller.ts` for the Atom feed and the category sub-feeds, and `css.ts` or
`calendar-css.ts` for the two stylesheets. A row that reports the production module throwing names
the same place.

A stylesheet row fails for one of two reasons, and both read as `drift`: a rule group no longer holds
the computed style it sets, or a cropped region differs from its baseline. The row that failed names
the rule group, so the selector that stopped matching is the first thing to look at. A baseline
difference is only drift once you have ruled out the other causes, which are listed under "Stylesheet
baselines".

A row that skips is coverage, not drift. It says the window, the inbox or the page held nothing of
that shape, which is why a pass on an unseeded calendar or an empty inbox shows the feeds still
decode rather than that their features were exercised. The checks that need seeding name what to
seed: a recurring series for the expander's series and exclusion rows, a video meeting or an
invitation for the conference and RSVP rows, a task for the Tasks rows, and unread mail in a category
for the category rows.

A run that never reached a signed-in session, or never reached Google, is not a verdict on the wire
format. For the calendar that is an HTTP 401, a `ServiceLogin` redirect or Google's unauthenticated
error envelope; for the Atom feed it is a 401, a `ServiceLogin` page or an HTML page with no feed in
it, which Magimail's poller reads as `auth_required`. A non-HTML body with no `<fullcount>` is a
failed row instead, so a changed feed reads as drift rather than as a signed-out session. A
stylesheet check that finds neither page in a loaded, signed-in state reports `page-not-ready`, and a
crop with no baseline to compare against reports `baseline-missing` rather than drift or a pass. An
administrator's block is `restricted` and an HTTP 429 is `rate-limited`: both say Google declined to
answer, so neither can be read as a change in the wire format.

No check gates a pull request. Google changes its answers and its pages independently of any commit in
this repository, so a red run means Google moved; run the checks when verifying sync health, after
changing a parser or a stylesheet, or on a schedule.

## Running the driver

The checks load each app's production module from its build, so build the core and both apps first:

```bash
pnpm --filter @magic-apps/core run build
pnpm --filter magical run build
pnpm --filter magimail run build
```

Then run the driver against a cloud browser, or against a Chrome on this machine:

```bash
export BROWSERLESS_TOKEN=…        # see "The token and the profile"
node tools/canary/run.mjs --cloud --cloud-profile magic-apps --open-pages
node tools/canary/run.mjs --endpoint http://127.0.0.1:9222 --open-pages
```

`--cloud` connects to a Browserless cloud browser instead of a CDP endpoint, and takes neither
`--endpoint` nor `--allow-remote-endpoint`: the token in the connection URL is what authorises it.
`--cloud-profile <name>` is the authenticated profile that session restores. Those three are what
the weekly workflow runs, and the local run is "Local browser" below.

`--skip-css` leaves the two stylesheet checks out of the run, so the other seven still run on a
machine that has no baselines. The weekly workflow passes it, because the baselines are a property of
one machine's Chromium and viewport and are never committed; a run on the machine that recorded them
does not.

`--open-pages` applies to both paths. Every check attaches to a page already open in the browser and
never opens one itself, so this is what creates the calendar and mail pages in a cloud session that
starts with no tabs, or in a local browser that has not been to both yet. It opens only the page
that is missing, waits for each opened page to report `document.readyState` as `complete`, and
leaves a page that is already there alone. Without it, a missing page is reported as
`no-calendar-target` or `no-mail-target`.

`--endpoint <url>` points at another CDP endpoint (default `http://127.0.0.1:9222`), `--target
<match>` picks each check's page target by a substring of its title, and `--range <days>` sets the
event range (default `14`). `--css-baseline-dir <path>` says where the stylesheet baselines live,
`--record-css-baseline` records them, and `--adopt-css-baseline` replaces one that exists.
`--help` prints the same list. An endpoint on another host is refused unless
`--allow-remote-endpoint` is passed, because reaching a CDP endpoint means controlling the browser
behind it.

### Cloud browser

The weekly run uses a Browserless cloud browser. `.github/workflows/canary.yml` runs every Monday at
06:17 UTC and can be dispatched by hand; it never runs on a pull request, because Google changes
its answers independently of any commit. It builds the core and both apps, then runs

```bash
node tools/canary/run.mjs --cloud --cloud-profile magic-apps --open-pages --skip-css
```

with `BROWSERLESS_TOKEN` in the environment. The driver's output is written into the job summary.
Exit 1 and exit 2 both fail the job, so the failure email fires either way, and the summary names
which one it was: a check that failed wants the app source beside it, and a run that was not judged
wants the reason and the step that answers it. Exit 1 also opens an issue labelled `canary`, or
comments on the open one, and a later passing run closes it; exit 2 opens no issue, so a lapsed
session never looks like drift.

A WebSocket connection to the vendor's CDP endpoint provisions one browser with the profile
restored in it. The driver builds the connection URL as
`wss://production-sfo.browserless.io/chromium?token=<token>&profile=<name>`;
`tools/canary/browserless.mjs` is the only place that spells it, and no line the driver prints
holds it.

Three properties of that endpoint shape the cloud path:

- **There is no `/json/list`.** Browserless hands out the connection itself and keeps no list of
  open tabs to fetch, so the driver asks the browser for its pages with `Target.getTargets` and
  attaches to the one a check needs with `Target.attachToTarget` and `flatten: true`. That page's
  commands go down the same socket carrying the session id the attach answered with.
- **One connection per run.** A second connection would provision a second browser with its own
  restored profile and its own page list, so the whole run shares one socket. The driver sends
  `Browser.close` at the end rather than closing the socket alone, so the vendor's browser ends
  there instead of holding a concurrency slot until its timeout.
- **A fresh browser has no tabs.** `--open-pages` creates `https://calendar.google.com/` and
  `https://mail.google.com/` in the session, waits for each to report `document.readyState` as
  `complete`, and detaches again before the checks run. A page already open in the session is
  reused rather than duplicated.

Those details are the vendor's, not this project's. They were read on 2026-12-29 from
`docs.browserless.io`: `baas/connection-url-patterns` for the endpoint, the paths and the `token`
parameter, `baas/features/authenticated-profiles` for `?profile=<name>` and what a profile
restores, `baas/launch-options` and `overview/connection-urls` for the regional hosts,
`baas/best-practices` for the concurrency and session-duration limits, and
`overview/unit-consumption` for how browser time is billed. If a session stops answering after a
vendor change, those pages are what to re-read.

### The token and the profile

Two credentials are needed. `BROWSERLESS_TOKEN` is the account's API token, which the driver reads
from the environment and never from a flag, so it stays out of argument lists. The profile is the
name passed to `--cloud-profile`, which is what makes a session start signed in as the burner; it is
not a secret, and a session without it is a fresh browser with no Google session in it.

Set the GitHub secret from the local token store without putting the value in the repository, a
commit, a command line or your shell history. `gh` prompts for the value on stdin with hidden input
when no `--body` is given:

```bash
gh secret set BROWSERLESS_TOKEN
```

The Browserless CLI keeps its own copy in your OS keychain, or in `~/.browserless/config.json` when
no keychain is in use; `browserless auth status` says which. Whatever reads the token out of that
store can pipe it into the same command with `… | gh secret set BROWSERLESS_TOKEN`. Pass it as
`--body` and it lands in a process's argument list, which is what this avoids.

The workflow passes `--cloud-profile magic-apps` unless a repository variable `BROWSERLESS_PROFILE`
names another profile. Set that variable when the profile is called something else.

### Free plan limits

Browserless's free plan caps a session at 2 minutes and includes 1,000 units a month, about 8 hours
of browser time; a browser session uses one unit per 30 seconds, rounded up, and the plan allows two
concurrent browsers. The monthly allowance is not the constraint for a weekly run of at most two
minutes; the session cap is. A run that has not finished when the two minutes are up has its browser
taken away, the checks after that report `cloud-session-closed`, and the job exits 2. Re-run it by
hand to see whether the cap was the cause. The next plan up, Prototyping, raises the session cap to
15 minutes, which leaves room for a run that opens both pages.

### Re-authenticating a cloud run

A run that exits 2 with `auth-expired` means the burner session in the profile has expired. The
cloud browser cannot be signed in by hand, so the sign-in happens locally and is captured into the
profile:

```bash
browserless profile launch --browser chrome --profile Default   # sign in as the burner here
browserless profile refresh --name magic-apps
```

`profile refresh` captures cookies, `localStorage` and `IndexedDB` from the local browser profile
and overwrites the cloud profile of that name; `localStorage` and `IndexedDB` cover every origin the
local profile touched, and `sessionStorage` is left out because a single tab's copy of it would
restore a stale OAuth or CSRF token. The CLI reads its token from `--token`, then
`BROWSERLESS_TOKEN`, then the OS keychain, then `~/.browserless/config.json`. `browserless profile
list` shows the profiles the token can reach, and `browserless profile upload --name <name>` creates
one that does not exist yet.

The first sign-in of the burner is the same procedure: sign in at `https://calendar.google.com/`
and `https://mail.google.com/` in the local browser the profile was launched with, and refresh the
profile once both pages are showing the account.

### Local browser

Without `--cloud` the driver attaches to a Chrome or Chromium you started, and nothing about the run
touches the cloud account. Start it with a debugging port and a profile directory of its own:

```bash
# macOS
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --remote-debugging-port=9222 --user-data-dir="$HOME/.canary-chrome"
# Linux
chromium --remote-debugging-port=9222 --user-data-dir="$HOME/.canary-chrome"
```

Chrome ignores `--remote-debugging-port` on its default profile directory, so a dedicated
`--user-data-dir` is required rather than a convenience. That directory is also what keeps the
burner's session between runs, and it holds that account's cookies, so treat it the way the
Browserless profile is treated.

Sign in as the burner at `https://calendar.google.com/` and `https://mail.google.com/` in that
window, then run:

```bash
node tools/canary/run.mjs --endpoint http://127.0.0.1:9222 --open-pages
```

The endpoint defaults to that address, so `node tools/canary/run.mjs --open-pages` is the same run.
`--open-pages` opens whichever of the two pages the browser does not already have and waits for it
to load; leave both open and the driver attaches to them and opens nothing. Neither the driver nor
the browser signs in: a 401 or a sign-in page is reported as `auth-expired`, and the same run
answers it once you sign in in that window.

### Stylesheet baselines

Both apps make visual changes by injecting a stylesheet over Google's page, and nothing in the unit
tests can say whether Google still matches a selector: a rule that stops matching does nothing, so
the page goes back to opaque white, chrome that was hidden returns, or a panel goes translucent. The
two stylesheet checks answer that on the same page the other checks read, with the production sheet
loaded out of the app build and injected into the live page.

Each check runs at a fixed viewport, 1280 by 800 at scale factor 1 with a 1024-wide pass for
Magical's narrow layout, with an emulated colour scheme, and switches transitions and animations off
for the length of the pass. The page has to be in front for its layout to follow the emulated
metrics, so a check brings its tab forward and the driver puts whichever page was in front back
afterwards. The probe sheet, the viewport override and the emulated media are removed in a `finally`,
so the browser is left as it was found.

Computed styles cover the rule groups. A crop covers what computed styles do not name: a PNG of a
stable region, with no timestamp, unread count, avatar or ad in it. Baselines live outside the repo,
at `/var/lib/canary/css-baseline` by default and overridable with `--css-baseline-dir`, because a
crop is a property of the machine's Chromium and viewport rather than of the branch. The directory
holds:

- `magimail-lockup-light.png` and `magimail-lockup-dark.png`: the Gmail lockup in the header under
  the light and dark sheets.
- `magimail-rail-dark.png`: the companion icon strip under the dark sheet.
- `magical-today-controls.png`: the Today and date-arrow controls in the Calendar header.
- `RECORDED`: the date and description of each crop, written when a baseline is recorded or adopted.

A missing baseline is not judged: the check exits 2 with `baseline-missing`, never drift and never a
pass. Recording is a deliberate step, separate from checking:

```bash
mkdir -p /var/lib/canary/css-baseline   # once, owned by the user that runs the canary
node tools/canary/run.mjs --record-css-baseline
```

`--record-css-baseline` records every crop that does not already have a baseline and refuses to
replace one that does. Replacing a baseline is adopting a new rendering:

```bash
node tools/canary/run.mjs --record-css-baseline --adopt-css-baseline
```

Do that only after opening both images and satisfying yourself the new rendering is the one the app
should produce; a rule that matched too much looks calm once the baseline was taken while it was
broken. On a difference the check writes the fresh crop beside the baseline as `<name>.now.png` so
both can be looked at, and never replaces the baseline itself. A Chromium image bump, a different
viewport or a page state a person changed (an open companion drawer, a switched tab) invalidates a
crop and is a reason to re-adopt, not drift in the app.

### Exit codes

The driver prints each check's table and a closing outcome covering every check, then exits with
the combined code. A failure in any check fails the run, and a check that never reached a signed-in
page exits 2 unless another check failed:

| Exit | Reason                 | What it means                                                                                                    |
| :--- | :--------------------- | :--------------------------------------------------------------------------------------------------------------- |
| 0    | `passed`               | Every check passed against the signed-in feeds and pages.                                                        |
| 1    | `failed`, `http-error` | A check failed, or a feed answer was not the feed; compare it with the app's source.                             |
| 1    | `json-parse`           | The calendar answer was not JSON, so no check could run on it.                                                   |
| 1    | `drift`                | A stylesheet rule stopped matching or matched too much, or a baseline crop differs from its baseline.            |
| 1    | `record-refused`       | A baseline was already recorded and `--record-css-baseline` ran without `--adopt-css-baseline`.                  |
| 2    | `auth-expired`         | A request reached Google without a signed-in session. Sign in again.                                             |
| 2    | `restricted`           | Google refused the endpoints for this account, so the answer says nothing about the wire format.                 |
| 2    | `rate-limited`         | Google answered HTTP 429; nothing about the feed is known either way.                                            |
| 2    | `transport-error`      | A request made from the signed-in page never reached Google.                                                     |
| 2    | `cdp-unreachable`      | Nothing answered CDP; the local browser is stopped or still starting, or the cloud session never opened.         |
| 2    | `cdp-socket`           | A page socket never opened or stopped answering: the browser is stuck.                                           |
| 2    | `cloud-session-closed` | A cloud session that was open ended mid-run: the free plan's 2-minute cap, or the vendor ended it.               |
| 2    | `no-calendar-target`   | The browser has no `calendar.google.com` page open.                                                              |
| 2    | `no-mail-target`       | The browser has no `mail.google.com` page open.                                                                  |
| 2    | `page-not-ready`       | The mail or calendar page is not a loaded, signed-in view. Wait for it, or sign in again.                        |
| 2    | `baseline-missing`     | A visual baseline has never been recorded on this machine; look at the page and record it, or pass `--skip-css`. |

The next step each reason prints is the one for the browser the run used. Locally that means signing
in or opening the page in that browser; under `--cloud` it means signing in locally and running
`browserless profile refresh`, and a missing page means passing `--open-pages`.

The closing lines count what every check ran and skipped, and then the same counts per check, so a
skip can be traced to the feed that earned it. Seed the four scenarios the `running-the-canaries`
skill names, leave unread mail in the burner inbox, and record the stylesheet baselines, before
reading a pass as coverage.

## Privacy

Every check evaluates the live data **strictly in memory**:

- **Zero disk writes and no caching.** No answer or parsed record is saved to disk or to a fixture,
  and the payload is discarded once it has been read.
- **No content in the output.** Nothing prints an event title, summary, description, attendee address
  or meeting link, nor a message subject, sender, snippet or address. Only counts, array lengths,
  index positions, data types and field names are printed.
- **No page titles either.** Google puts the signed-in account's address in a page target's title, so
  a run names a page by its URL host, and `--target` matches a title without printing it.
- **A test account only.** Run against a dedicated test account, never a primary personal profile.
  The burner account is a real Google account, so its address stays out of tracked files, commit
  messages and these docs; `pnpm run privacy` refuses a non-synthetic address. The Browserless
  profile holds that account's cookies, so it is as sensitive as a browser profile on your own
  machine: never export it, commit it or copy it to another account.
- **The session cookie stays in a variable.** The Tasks check reads `SAPISID` over CDP to sign its one
  request and never prints it, writes it, or puts it in an error message. The Gaia ID and the page's
  API key are read inside the page, so `initialdata` and the account's address never reach Node.
- **No baseline in the repo.** The stylesheet checks' crops and baselines live outside the repo, on
  this machine's own path, and are never committed or printed. They hold the Gmail lockup, the
  companion icon strip or the Today controls, never a message, timestamp, unread count or avatar. The
  `RECORDED` note beside them carries dates and descriptions, never the account's address.
- **The Browserless token never prints.** The driver reads it from `BROWSERLESS_TOKEN`, keeps it in
  the connection URL inside `tools/canary/browserless.mjs`, and redacts the token, its URL-encoded
  form and any `token=` query value out of every line it prints, on the local path as well as the
  cloud one. The workflow passes it in the environment, on no command line, and enables no shell
  trace.

## What the checks cannot cover

- **The app's own plumbing.** A check reads a feed and runs a parser. None of them exercises the
  partition's session fetch, `observeSyncState` and `observeCalendarIds` in `calendar-sync-state.ts`
  and `calendar-identity.ts`, which watch a partition's requests through `webRequest` to learn the
  account and its sync state, or the Atom poller's `atom-state` file and scheduling. The running app
  and the unit tests cover those.
- **AppKit vibrancy.** Magical's transparency rules are excluded and reported as a skip, and
  Magimail's are only checked as computed `background-color`, because a browser driven over CDP has
  no vibrancy behind the page.
- **State that needs a click.** A dialog, Quick settings dropdown, open companion panel, ad row, Ask
  Gemini button, event editor, full-screen Tasks embed and the side-panel inversion all skip until
  their element is on the page. No check drives clicks or resolves DOM action hooks.
- **Magimail's preload.** The category fold hides rows the preload marks, and a page the driver
  attached to runs no Magimail preload, so that rule group is reported as a skip rather than a pass.
- **Subframes that are cross-origin.** The Magimail subframe sheet is measured inside the live Gmail
  child frame at `ogs.google.com`, which the app also injects into and which shares the page's
  process. The Magical full-screen Tasks subframe is reported as a skip until Tasks is open.
- **Sign-in.** No check authenticates. Each attaches to a page someone has already signed in and
  reports an expired session rather than signing in again, and neither feed can be fetched from an
  unauthenticated runner. The weekly workflow therefore restores the burner's session from a
  Browserless profile, and renewing that session means signing in locally and refreshing the
  profile.
