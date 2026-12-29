# Live canary driver

`tools/canary-box/run.mjs` runs two live checks against one signed-in browser: the calendar wire
check in `tools/canary/calendar-sync.mjs`, which is the same set the Magical-app driver runs, and
the Gmail Atom feed check in `tools/canary/gmail-atom.mjs`. That browser is either a Browserless
cloud session, restored from an authenticated profile holding the burner account's session, or a
local Chromium the caller started and pointed `--endpoint` at. The weekly GitHub Actions workflow
uses the cloud session; a person runs the local one.

```mermaid
flowchart LR
    G["GitHub Actions, weekly or dispatched"] -->|"wss://…/chromium?token&profile"| B["Browserless cloud browser"]
    B --> P["calendar.google.com and mail.google.com, opened by --open-pages"]
    H["run.mjs on your machine"] -->|"CDP, 127.0.0.1:9222"| C["local Chromium, signed in as the burner"]
```

## What the checks give you

- **Calendar sync** asks the signed-in calendar page for the sync feed and reads it with Magical's
  production decoder. It checks the envelope, the sync token, the pinned event indices and the
  decoder's own parse, and its `Coverage:` rows say which feed features the window exercised.
- **Gmail Atom** asks the signed-in mail page for `/mail/feed/atom` and reads it with Magimail's
  production poller. It checks that the feed carries a readable `fullcount`, that each entry
  resolves a message id, and that the entry's fields and its id-to-thread-id mapping match what the
  app reads. It drives the poller's pure parser rather than an `AtomFeedPoller` instance, so no
  atom-state file is written and no seen ids are tracked.

The feed has to be asked from a `mail.google.com` page, because Google answers it same-origin only
and a request from the calendar page fails on CORS. Every check attaches to a page already open in
the browser and never opens one itself, which is what `--open-pages` is for on a cloud session that
starts with no tabs.

## Cloud browser

The weekly run uses a Browserless cloud browser. `.github/workflows/canary.yml` runs every Monday at
06:17 UTC and can be dispatched by hand; it never runs on a pull request, because Google changes
its answers independently of any commit. It builds the core and both apps, then runs

```bash
node tools/canary-box/run.mjs --cloud --cloud-profile magic-apps --open-pages
```

with `BROWSERLESS_TOKEN` in the environment. The driver's output is written into the job summary.
Exit 1 and exit 2 both fail the job, so the failure email fires either way, and the summary names
which one it was: a check that failed wants the app source beside it, and a run that was not judged
wants the reason and the step that answers it.

### One connection is one session

A WebSocket connection to the vendor's CDP endpoint provisions one browser with the profile
restored in it. The driver builds the connection URL as
`wss://production-sfo.browserless.io/chromium?token=<token>&profile=<name>`;
`tools/canary-box/browserless.mjs` is the only place that spells it, and no line the driver prints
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

The profile holds the burner account's cookies, so treat it as a credential: do not export it,
commit it or copy it to another account.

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

## Run the driver

The checks load each app's production module from its build, so build both apps first:

```bash
pnpm --filter @magic-apps/core run build
pnpm --filter magical run build
pnpm --filter magimail run build
```

Then run it against a cloud browser, or against a local Chromium:

```bash
export BROWSERLESS_TOKEN=…        # see "The token and the profile"
node tools/canary-box/run.mjs --cloud --cloud-profile magic-apps --open-pages
node tools/canary-box/run.mjs     # a local Chromium on 127.0.0.1:9222
```

`--cloud` connects to a Browserless cloud browser instead of a CDP endpoint, and takes neither
`--endpoint` nor `--allow-remote-endpoint`: the token in the connection URL is what authorises it.
`--cloud-profile <name>` is the authenticated profile that session restores, and `--open-pages`
creates the calendar and mail pages in a session that has none. Those three are what the weekly
workflow runs; the cloud path is the "Cloud browser" section above.

`--endpoint <url>` points at another CDP endpoint (default `http://127.0.0.1:9222`), `--target
<match>` picks each check's page target by a substring of its title, and `--range <days>` sets the
event range (default `14`). `--help` prints the same list. An endpoint on another host is refused
unless `--allow-remote-endpoint` is passed, because reaching a CDP endpoint means controlling the
browser behind it.

### Local Chromium

Without `--cloud` the driver attaches to a Chromium you started yourself, and the profile directory
is what keeps its session between runs:

```bash
chromium --remote-debugging-port=9222 --user-data-dir="$HOME/.canary-chromium" &
node tools/canary-box/run.mjs
```

Sign that browser in as the burner and leave `https://calendar.google.com/` and
`https://mail.google.com/` open; the driver neither signs in nor opens either page on this path.
That profile directory holds the burner account's cookies, so treat it the way the cloud profile is
treated.

### Exit codes

The driver prints each check's table and a closing outcome covering both, then exits with the
combined code. A failure in either check fails the run, and a check that never reached a signed-in
page exits 2 unless the other check failed:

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

An unseeded burner calendar and an inbox with nothing unread both pass with skips. The envelope and
index checks run on any signed-in session, so the run exits 0 while the `Coverage:` checks read
`skip`, and the closing line says how many checks each feed skipped. A pass on a calendar with
nothing seeded in it, or an inbox holding no unread mail, says the feeds still decode, not that
their features were exercised; seed the four scenarios the `running-the-canaries` skill names and
leave unread mail in the burner inbox before reading a run as coverage.

## Privacy

The driver keeps the canary's privacy properties. Both feeds stay in memory, nothing is written to
disk, and only counts, array lengths, index positions, data types and field names are printed: no
event titles, attendees or meeting links, and no message subjects, senders, snippets or addresses.
The Atom check drives the poller's pure parser rather than a poller instance, so it persists no
state. The driver prints no page target titles either, since Google puts the signed-in account's
address in them; a run names a page by its URL host, and `--target` matches a title without
printing it.

The Browserless token never prints. The driver reads it from `BROWSERLESS_TOKEN`, keeps it in the
connection URL inside `tools/canary-box/browserless.mjs`, and redacts the token, its URL-encoded
form and any `token=` query value out of every line it prints, on the local path as well as the
cloud one. The workflow passes it in the environment, on no command line, and enables no shell
trace.

The burner account is a real Google account, so its address stays out of tracked files, commit
messages and the docs; `pnpm run privacy` refuses a non-synthetic address.
