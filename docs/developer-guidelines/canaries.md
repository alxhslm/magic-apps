# Live canaries

Two canaries hand Google's live responses to the parsers the apps ship, so a change on Google's side
reaches this project as a failing check rather than as a bug report. Unit test fixtures pin what the
parsers do with saved responses; only a live run says the live responses still look like them.

```mermaid
flowchart LR
    W["GitHub Actions, weekly or dispatched"] -->|"wss://…/chromium?token&profile"| B["Browserless cloud browser"]
    B --> P["calendar.google.com and mail.google.com, opened by --open-pages"]
    H["tools/canary/run.mjs on your machine"] -->|"CDP, 127.0.0.1:9222"| L["local Chromium, signed in as the burner"]
    L --> Q["calendar.google.com and mail.google.com, opened by --open-pages"]
    P --> K["the checks in tools/canary/checks/"]
    Q --> K
    K --> R["one table per check and a combined outcome"]
```

| Canary     | Module                                  | Asks for                                 | Measured against                                                    |
| :--------- | :-------------------------------------- | :--------------------------------------- | :------------------------------------------------------------------ |
| Calendar   | `tools/canary/checks/calendar-sync.mjs` | the sync feed, `sync.prefetcheventrange` | [`calendar-decoder.ts`](../../apps/magical/src/calendar-decoder.ts) |
| Gmail Atom | `tools/canary/checks/gmail-atom.mjs`    | `/mail/feed/atom`                        | [`atom-poller.ts`](../../apps/magimail/src/atom-poller.ts)          |

The check modules and their unit tests live under `tools/canary/checks/`, and the driver that runs
them is `tools/canary/run.mjs`, beside the Browserless adapter in `tools/canary/browserless.mjs` and
the local browser's in `tools/canary/local-browser.mjs`. Each check runs in plain Node and loads its
app's production parser from the build the app ships (`apps/magical/dist/calendar-decoder.js`,
`apps/magimail/dist/atom-poller.js`) with Electron stubbed, so a check needs no app running. The
driver runs every check against one signed-in browser: either a Browserless cloud session restored
from an authenticated profile holding the burner account's session, or a Chrome or Chromium on this
machine that it is pointed at with `--endpoint`. The weekly GitHub Actions workflow uses the cloud
session; a person runs the local one.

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

`--open-pages` applies to both paths. Every check attaches to a page already open in the browser and
never opens one itself, so this is what creates the calendar and mail pages in a cloud session that
starts with no tabs, or in a local browser that has not been to both yet. It opens only the page
that is missing, waits for each opened page to report `document.readyState` as `complete`, and
leaves a page that is already there alone. Without it, a missing page is reported as
`no-calendar-target` or `no-mail-target`.

`--endpoint <url>` points at another CDP endpoint (default `http://127.0.0.1:9222`), `--target
<match>` picks each check's page target by a substring of its title, and `--range <days>` sets the
event range (default `14`). `--help` prints the same list. An endpoint on another host is refused
unless `--allow-remote-endpoint` is passed, because reaching a CDP endpoint means controlling the
browser behind it.

### Cloud browser

The weekly run uses a Browserless cloud browser. `.github/workflows/canary.yml` runs every Monday at
06:17 UTC and can be dispatched by hand; it never runs on a pull request, because Google changes
its answers independently of any commit. It builds the core and both apps, then runs

```bash
node tools/canary/run.mjs --cloud --cloud-profile magic-apps --open-pages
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

### Exit codes

The driver prints each check's table and a closing outcome covering every check, then exits with
the combined code. A failure in any check fails the run, and a check that never reached a signed-in
page exits 2 unless another check failed:

| Exit | Reason                 | What it means                                                                                             |
| :--- | :--------------------- | :-------------------------------------------------------------------------------------------------------- |
| 0    | `passed`               | Every check passed against the signed-in feeds.                                                           |
| 1    | `failed`, `http-error` | A check failed, or a feed answer was not the feed; compare it with the app's parser.                      |
| 1    | `json-parse`           | The calendar answer was not JSON, so no check could run on it.                                            |
| 2    | `auth-expired`         | A request reached Google without a signed-in session. Sign in again.                                      |
| 2    | `cdp-unreachable`      | Nothing answered CDP; the local Chromium is stopped or still starting, or the cloud session never opened. |
| 2    | `cdp-socket`           | A page socket never opened or stopped answering: the browser is stuck.                                    |
| 2    | `cloud-session-closed` | A cloud session that was open ended mid-run: the free plan's 2-minute cap, or the vendor ended it.        |
| 2    | `no-calendar-target`   | The browser has no `calendar.google.com` page open.                                                       |
| 2    | `no-mail-target`       | The browser has no `mail.google.com` page open.                                                           |

The next step each reason prints is the one for the browser the run used. Locally that means
signing in or opening the page in that Chromium; under `--cloud` it means signing in locally and
running `browserless profile refresh`, and a missing page means passing `--open-pages`.

The closing line of a pass counts the checks each feed ran and skipped. Seed the four scenarios the
`running-the-canaries` skill names and leave unread mail in the burner inbox before reading a run as
coverage.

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
- **Sign-in.** No check authenticates. Each attaches to a page someone has already signed in and
  reports an expired session rather than signing in again, and neither feed can be fetched from an
  unauthenticated runner. The weekly workflow therefore restores the burner's session from a
  Browserless profile, and renewing that session means signing in locally and refreshing the
  profile.
