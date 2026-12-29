# Canary box

The live canary runs in two places, and both drive the same nine checks through
`tools/canary-box/run.mjs`. A weekly GitHub Actions workflow opens a Browserless cloud browser
restored from an authenticated profile and runs the seven feed checks there; a headless Linux box
runs every check, stylesheets included, against a Chromium container holding one burner account's
signed-in session. The container is the local and fallback path, and the only one of the two that
can run the stylesheet checks.

The nine checks are the calendar wire check in `tools/canary/calendar-sync.mjs`, which is the same
set the Magical-app driver runs; Magical's own calendar request and its recurrence expander, in
`calendar-poller.mjs` and `calendar-recurrence.mjs`; the invitation and link shapes in
`calendar-invites.mjs`; the Google Tasks read in `calendar-tasks.mjs`; the Gmail Atom feed check in
`gmail-atom.mjs`; the category sub-feeds in `gmail-categories.mjs`; and the two injected-stylesheet
checks in `magimail-css.mjs` and `magical-css.mjs`.

```mermaid
flowchart LR
    H["run.mjs on the box"] -->|"CDP, 127.0.0.1:9222"| R["cdp-relay.py, container port 9223"]
    R -->|"127.0.0.1:9222"| C["Chromium, profile in /config"]
    V["Selkies web VNC, 127.0.0.1:3001"] --- C
    Y["your browser over an SSH tunnel"] -->|"https://127.0.0.1:3001"| V
```

## What the checks give you

- **Calendar sync** asks the signed-in calendar page for the sync feed and reads it with Magical's
  production decoder. It checks the envelope, the sync token, the pinned event indices and the
  decoder's own parse, and its `Coverage:` rows say which feed features the window exercised.
- **Calendar poller** drives an actual `CalendarPoller` with a fetch that runs inside the
  signed-in page, so the request body the app itself sends is the one Google answers. It checks the
  body the poller built (its own client label, its capability block and the calendars it names),
  that Google accepted it, that the production decoder read the answer, and that the
  `secondarycalendars` RPC the poller calls first still parses.
- **Recurrence expansion** hands the decoded live payload to
  `expandRecurringEvents` from `calendar-recurrence.ts`. It checks that the expander runs, that
  every event it emits has an id, two instants and falls in the window, that a standalone event
  comes through unchanged, that no occurrence is emitted at a slot the series' own schedule never
  listed, and that an occurrence an `EXDATE` rule excludes is not emitted.
- **Invitations and links** reads the conference link, the guest list, the account's own answer and
  the `eid` of whatever events the window holds, through `unwrapRedirectors` and the event-link
  readers. It skips each shape the window did not carry rather than passing it.
- **Google Tasks** drives `TasksPoller` with the request made inside the calendar page: a
  `SAPISIDHASH` signed over the session's `SAPISID` cookie, the account's Gaia ID and the page's API
  key. It checks the signed headers the poller built, that Google answered the request, and that the
  decoder read the answer.
- **Gmail Atom** asks the signed-in mail page for `/mail/feed/atom` and reads it with Magimail's
  production poller. It checks that the feed carries a readable `fullcount`, that each entry
  resolves a message id, and that the entry's fields and its id-to-thread-id mapping match what the
  app reads. It drives the poller's pure parser rather than an `AtomFeedPoller` instance, so no
  atom-state file is written and no seen ids are tracked.
- **Gmail categories** asks the same mail page for the main feed and each category sub-feed the
  poller reads, at the addresses `categoryFeedUrl` in `atom-poller.ts` returns. It checks that every
  sub-feed answered with a readable `fullcount` and that its ids resolve, and it runs the
  production `resolveMessageCategory` over the two sets. A category the inbox holds no unread mail
  in is skipped rather than passed, and the classification is skipped when a sub-feed failed to
  answer, which is also when the poller withholds it.
- **Magimail stylesheet** loads Magimail's production composition out of
  `apps/magimail/dist/css.js`, injects it into the live Gmail page and removes it again. It checks
  the base integration (the hidden apps launcher, the transparent vibrancy containers, the opaque
  local panels, the scrollbars, and the ad rule leaving genuine inbox rows alone), the dark
  inversion and every per-element reset (`html` filter, `color-scheme`, counter-inverted images,
  monochrome icons, chrome text colour, companion-tab icons, the lockup clip and wordmark overlay),
  the light-mode resets, the ad and companion-sidebar hiding, and the subframe sheet inside a live
  Gmail child frame. It also compares cropped regions of the Gmail lockup and the companion icon
  strip with the baselines kept outside the repo. Rules whose elements depend on Magimail's own
  preload or on a click (the category fold, an open dialog or companion panel, an ad row, an Ask
  Gemini button) are skipped with that reason rather than passed.
- **Magical stylesheet** does the same with `apps/magical/dist/calendar-css.js` on the live Calendar
  page: the hidden apps launcher, the banner layout and date truncation rules, the companion-rail
  hiding, the Tasks switcher hiding, the fact that neither `html` nor `body` is filtered, the
  panels that stay on the `Canvas` colour, and the side-panel inversion when a panel is open. The
  transparency rules are excluded and reported as skipped: they exist to let AppKit vibrancy show
  through, and the container's Chromium has no vibrancy to show. One cropped region (the Today and
  date-arrow controls) is compared with its baseline. The event editor header and the full-screen
  Tasks subframe skip until those views are open, which needs a click the check does not make.

The feeds have to be asked from the pages that own them: Google answers the Atom feed same-origin
only, a request from the calendar page fails on CORS, and the Tasks RPC is signed over
`calendar.google.com` and needs that origin's cookies. Every check attaches to a page already open
in the browser and never opens one itself, which is what `--open-pages` is for on a cloud session
that starts with no tabs.

## Cloud browser

The weekly run uses a Browserless cloud browser instead of the box.
`.github/workflows/canary.yml` runs every Monday at 06:17 UTC and can be dispatched by hand; it
never runs on a pull request, because Google changes its answers independently of any commit. It
builds the core and both apps, then runs

```bash
node tools/canary-box/run.mjs --cloud --cloud-profile canary --open-pages --skip-css
```

with `BROWSERLESS_TOKEN` in the environment. The driver's output is written into the job summary.
Exit 1 and exit 2 both fail the job, so the failure email fires either way, and the summary names
which one it was: a check that failed wants the app source beside it, and a run that was not judged
wants the reason and the step that answers it.

```mermaid
flowchart LR
    G["GitHub Actions, weekly or dispatched"] -->|"wss://…/chromium?token&profile"| B["Browserless cloud browser"]
    B --> P["calendar.google.com and mail.google.com, opened by --open-pages"]
```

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

The workflow passes `--cloud-profile canary` unless a repository variable `BROWSERLESS_PROFILE`
names another one. Set that variable when the profile is called something else.

### Free plan limits

Browserless's free plan caps a session at 2 minutes and includes 1,000 units a month, about 8 hours
of browser time; a browser session uses one unit per 30 seconds, rounded up, and the plan allows two
concurrent browsers. The monthly allowance is not the constraint for a weekly run of at most two
minutes; the session cap is. A run that has not finished when the two minutes are up has its browser
taken away, the checks after that report `cloud-session-closed`, and the job exits 2. Re-run it by
hand to see whether the cap was the cause. The next plan up, Prototyping, raises the session cap to
15 minutes, which leaves room for a run that opens both pages.

### Re-authenticating a cloud run

A run that exits 2 with `auth-expired` or `page-not-ready` means the burner session in the profile
has expired. The cloud browser cannot be signed in by hand, so the sign-in happens locally and is
captured into the profile:

```bash
browserless profile launch --browser chrome --profile Default   # sign in as the burner here
browserless profile refresh --name canary
```

`profile refresh` captures cookies, `localStorage` and `IndexedDB` from the local browser profile
and overwrites the cloud profile of that name; `localStorage` and `IndexedDB` cover every origin the
local profile touched, and `sessionStorage` is left out because a single tab's copy of it would
restore a stale OAuth or CSRF token. The CLI reads its token from `--token`, then
`BROWSERLESS_TOKEN`, then the OS keychain, then `~/.browserless/config.json`. `browserless profile
list` shows the profiles the token can reach, and `browserless profile upload --name <name>` creates
one that does not exist yet.

That cloud profile is a credential for the burner account, exactly as the container's volume is.
Do not export it, commit it or copy it to another account.

### What the cloud run does not do

`--skip-css` leaves the two injected-stylesheet checks out and reports them as skipped. Their crops
compare against baselines recorded on one machine's Chromium at a fixed viewport, so a cloud
browser would report drift that is not in the app. Nothing else differs: the seven feed checks run
the same production modules as they do on the box, and the `Coverage:` rows and skips mean the same
thing. Record and adopt baselines on the box only; `--record-css-baseline` is refused with
`--cloud`.

## Start and stop

```bash
docker compose -f tools/canary-box/compose.yaml up -d
docker compose -f tools/canary-box/compose.yaml stop
docker compose -f tools/canary-box/compose.yaml down
```

`up -d` starts Chromium with two tabs, `https://calendar.google.com/` and `https://mail.google.com/`.
Wait for both pages to load before running the driver: `docker compose -f tools/canary-box/compose.yaml
logs chromium` shows the relay's startup line a few seconds before the browser is up.

The container reports `healthy` in `docker compose -f tools/canary-box/compose.yaml ps` once the
relay answers CDP on `127.0.0.1:9223` inside it, and `unhealthy` when the relay has died, so a dead
relay is visible before a run reports that no calendar or mail page is open.

Those logs open with a warning that the contents of `/custom-cont-init.d` are not owned by root.
That is expected: the script is bind-mounted from the repository, so it belongs to your user
account rather than to root, and the image runs it anyway.

`stop` keeps the container and its signed-in profile, and `down` removes the container and the
network while keeping the profile volume. `down -v` also deletes the profile, so the burner account
has to sign in again.

## How the CDP port reaches Chromium

Chromium 156 accepts `--remote-debugging-port` but listens only on loopback; `--remote-debugging-address`
was removed from Chromium, and setting it is silently ignored. A Docker port publish arrives on the
container's bridge address instead, so the published port cannot reach Chromium directly.

`compose.yaml` pins an image tag for that Chromium build, so a relay that stops answering after an
image bump is the first thing to check.

`tools/canary-box/cdp-relay.py` listens on `0.0.0.0:9223` inside the container and forwards each
connection to `127.0.0.1:9222`. Compose mounts it and starts it from `/custom-cont-init.d` before the
desktop session launches Chromium, and publishes it as `127.0.0.1:9222:9223`. Nothing reaches
Chromium's own port from outside the container.

The relay carries bytes in both directions and reads none of them. Chromium echoes the `Host` header
into the `webSocketDebuggerUrl` of `/json/list`; the driver still rewrites that URL's host onto the
endpoint it listed from, so a browser reached under any other name or port opens its socket where the
list came from.

## What the container gives away

Both published ports are as sensitive as the session in the container. The image streams a whole
desktop, including a terminal with passwordless root inside the container, and the CDP port controls
the same browser, so each is published on the box's loopback and reached through an SSH tunnel. The
burner account is the only account that signs in there.

The container is the boundary. The image's Chromium wrapper sends Chromium's own output to
`/dev/null` and runs it with `--no-sandbox`, so anything the browser complains about is missing from
`docker compose logs`, and Chromium is not sandboxed inside the container either. Treat the
container, not the browser, as the thing that holds the session.

## First-time burner sign-in

Reach the web VNC through an SSH tunnel:

```bash
ssh -L 3001:127.0.0.1:3001 <user>@<box>
```

Open `https://127.0.0.1:3001`, accept the self-signed certificate, and sign in with the burner
account in the container's Chromium. Wait for the calendar grid to appear at
`https://calendar.google.com/` and the inbox at `https://mail.google.com/`, and leave both tabs
open. A tab that was opened before sign-in can stay on `workspace.google.com`, so navigate it to
`https://mail.google.com/` or `https://calendar.google.com/` once sign-in is done. Signing in
happens only here, in a person's browser at the VNC; the driver neither signs in nor opens either
page itself.

> [!WARNING]
> The `canary-box_chromium-config` volume holds the burner account's session cookies, so treat it as
> a secret. Do not copy it into the repository, a backup or another machine. Delete it with
> `docker compose -f tools/canary-box/compose.yaml down -v` when the burner account changes or the
> box is retired.

The burner account is a real Google account, so its address stays out of tracked files, commit
messages and the docs; `pnpm run privacy` refuses a non-synthetic address.

## Run the driver

The checks load each app's production module from its build, so build both apps first:

```bash
pnpm --filter @magic-apps/core run build
pnpm --filter magical run build
pnpm --filter magimail run build
node tools/canary-box/run.mjs
```

The Magical build carries the entries the calendar checks drive: `calendar-decoder.js`,
`calendar-recurrence.js`, `calendar-poller.js`, `tasks-poller.js`, `event-links.js` and
`calendar-css.js`. Magimail's `atom-poller.js` carries the category addresses, the parser and the
resolver the category check reads, and its `css.js` carries the composed Gmail stylesheet.

`--endpoint <url>` points at another CDP endpoint (default `http://127.0.0.1:9222`), `--target <match>`
picks each check's page target by a substring of its title, `--range <days>` sets the event range
(default `14`), and `--css-baseline-dir <path>` says where the visual baselines live (default
`/var/lib/canary-box/css-baseline`). `--help` prints the same list. An endpoint on another host is
refused unless `--allow-remote-endpoint` is passed, because reaching a CDP endpoint means
controlling the browser behind it.

`--cloud` connects to a Browserless cloud browser instead of a CDP endpoint, and takes neither
`--endpoint` nor `--allow-remote-endpoint`: the token in the connection URL is what authorises it.
`--cloud-profile <name>` is the authenticated profile that session restores, `--open-pages` creates
the calendar and mail pages in a session that has none, and `--skip-css` leaves the two stylesheet
checks out. Those four are what the weekly workflow runs; the cloud path is the "Cloud browser"
section above.

The driver prints each check's table, a closing line counting what every check ran and skipped, one
line of the same counts per check, then the combined outcome, and exits with the combined code. A
failure in any check fails the run, and a check that never reached a signed-in page exits 2 unless
another check failed:

| Exit | Reason                 | What it means                                                                                                  |
| :--- | :--------------------- | :------------------------------------------------------------------------------------------------------------- |
| 0    | `passed`               | Every check passed against the signed-in feeds.                                                                |
| 1    | `failed`, `http-error` | A check failed, or a feed answer was not the feed; compare it with the app's parser.                           |
| 1    | `json-parse`           | The calendar answer was not JSON, so no check could run on it.                                                 |
| 1    | `drift`                | An injected-stylesheet rule stopped matching (or matched too much), or a baseline crop differs.                |
| 1    | `record-refused`       | A baseline was already recorded and `--record-css-baseline` ran without `--adopt-css-baseline`.                |
| 2    | `auth-expired`         | A request reached Google without a signed-in session. Sign in again.                                           |
| 2    | `restricted`           | Google refused the endpoints for this account, so the request says nothing about the wire format.              |
| 2    | `rate-limited`         | Google answered HTTP 429; nothing about the feed is known either way.                                          |
| 2    | `transport-error`      | A request made from the signed-in page never reached Google.                                                   |
| 2    | `cdp-unreachable`      | Nothing answered CDP; the container is stopped, Chromium is still starting, or the cloud session never opened. |
| 2    | `cdp-socket`           | A page socket never opened or stopped answering: the relay or browser is stuck.                                |
| 2    | `cloud-session-closed` | A cloud session that was open ended mid-run: the free plan's 2-minute cap, or the vendor ended it.             |
| 2    | `no-calendar-target`   | The browser has no `calendar.google.com` page open.                                                            |
| 2    | `no-mail-target`       | The browser has no `mail.google.com` page open.                                                                |
| 2    | `page-not-ready`       | The mail or calendar page is not a loaded, signed-in view. Wait for it or sign in again.                       |
| 2    | `baseline-missing`     | A visual baseline has never been recorded on this machine; look at the page and record it.                     |

The next step each reason prints is the one for the browser the run used. On the box that means the
container's web VNC; under `--cloud` it means signing in locally and running `browserless profile
refresh`, and a missing page means passing `--open-pages`.

An unseeded burner calendar and an inbox with nothing unread both pass with skips. The envelope and
index checks run on any signed-in session, so the run exits 0 while the `Coverage:` checks read
`skip`, and the closing lines say how many checks each feed skipped. A pass on a calendar with
nothing seeded in it, or an inbox holding no unread mail, says the feeds still decode, not that
their features were exercised. The checks that need seeding name what to seed: a recurring series
for the expander's series and exclusion rows, a video meeting or an invitation for the conference
and RSVP rows, a task for the Tasks rows, unread mail in a category for the category rows. Seed the
four scenarios the `running-the-canaries` skill names, and leave unread mail in the burner inbox,
before reading a run as coverage.

## CSS visual checks and their baselines

Both apps make visual changes by injecting a stylesheet over Google's page. Nothing in the unit
tests can say whether Google still matches a selector: a rule that stops matching does nothing, so
the page goes back to opaque white, chrome that was hidden returns, or a panel goes translucent. The
two stylesheet checks answer that on the same container, with the production sheet loaded out of
the app build and injected into the live page.

Each check runs at a fixed viewport (1280 by 800 at scale factor 1, and 1024 wide for Magical's
narrow pass) with an emulated colour scheme, and switches transitions and animations off for the
length of the pass. The page has to be in front for its layout to follow the emulated metrics, so
a check brings its tab forward and the driver puts whichever page was in front back afterwards. The
probe sheet, the viewport override and the emulated media are removed in a `finally`, so the
container is left as it was found. A page that is not a loaded inbox or week view is reported as
`page-not-ready` rather than judged.

Computed styles cover the rule groups: hidden chrome, transparency, panels, dark and light resets,
ad hiding, sidebar hiding and the subframe sheet. A crop covers what computed styles do not name: a
PNG of a stable region, with no timestamp, unread count, avatar or ad in it.

Baselines live outside the repo, at `/var/lib/canary-box/css-baseline` by default (override with
`--css-baseline-dir`), because a crop is a property of this box's pinned Chromium and viewport, not
of the branch. The directory holds:

- `magimail-lockup-light.png` and `magimail-lockup-dark.png`: the Gmail lockup in the header under
  the light and dark sheets.
- `magimail-rail-dark.png`: the companion icon strip under the dark sheet.
- `magical-today-controls.png`: the Today and date-arrow controls in the Calendar header.
- `RECORDED`: the date and description of each crop, written when a baseline is recorded or adopted.

A missing baseline is not judged: the check exits 2 with `baseline-missing`, never drift and never a
pass. Recording is a deliberate step, separate from checking:

```bash
mkdir -p /var/lib/canary-box/css-baseline   # once on the box, owned by the user that runs the canary
node tools/canary-box/run.mjs --record-css-baseline
```

`--record-css-baseline` records every crop that does not already have a baseline and refuses to
replace one that does. Replacing a baseline is adopting a new rendering:

```bash
node tools/canary-box/run.mjs --record-css-baseline --adopt-css-baseline
```

Do that only after opening both images and satisfying yourself the new rendering is the one the app
should produce; a rule that matched too much looks calm once the baseline was taken while it was
broken. On a difference the check writes the fresh crop beside the baseline as `<name>.now.png` so
both can be looked at, and never replaces the baseline itself. A Chromium image bump, a different
viewport or a page state a person changed in the container (an open companion drawer, a switched
tab) invalidates a crop and is a reason to re-adopt, not drift in the app.

What the checks cannot judge on the box:

- **AppKit vibrancy.** Magical's transparency rules are excluded and reported as a skip, and
  Magimail's are only checked as computed `background-color`, because the container's Chromium has
  no vibrancy behind the page.
- **State that needs a click.** A dialog, Quick settings dropdown, open companion panel, ad row, Ask
  Gemini button, event editor, full-screen Tasks embed and the side-panel inversion all skip until
  their element is on the page. The checks do not drive clicks or resolve DOM action hooks.
- **Magimail's preload.** The category fold hides rows the preload marks, and the container's page
  has no Magimail preload, so that rule group is reported as a skip rather than a pass.
- **Subframes that are cross-origin.** The Magimail subframe sheet is measured inside the live
  Gmail child frame at `ogs.google.com`, which the app also injects into and which shares the
  page's process. The Magical full-screen Tasks subframe is reported as a skip until Tasks is open.

The driver keeps the canary's privacy properties. Every feed stays in memory, nothing is written to
disk, and only counts, array lengths, index positions, data types and field names are printed: no
event titles, attendees or meeting links, and no message subjects, senders, snippets or addresses.
The Atom check drives the poller's pure parser rather than a poller instance, so it persists no
state. The driver prints no page target titles either, since Google puts the signed-in account's
address in them; a run names a page by its URL host, and `--target` matches a title without
printing it.

The stylesheet checks keep the same properties. Their expressions read computed styles and boxes,
and the only images are the cropped regions, which hold the Gmail lockup, the companion icon strip
or the Today controls and nothing from the mailbox. No baseline or crop is committed to the repo or
printed; on `--record-css-baseline` the images and the `RECORDED` note are written into the baseline
directory on the box, and the output names their paths and sizes only. The `RECORDED` note carries
the date and each crop's description, never the account's address.

The Tasks check reads the session's `SAPISID` cookie over CDP, because the request it signs needs
the value. It is held in a local variable for the length of one request and never printed, written
to disk or put in an error message. The Gaia ID and the page's API key are read inside the page by
shape, so `initialdata` and the account's address never enter the driver, and the poller is driven
without the account's address so nothing here reads it either.

## Re-authenticating

This is the box's procedure; a cloud run is re-authenticated in "Re-authenticating a cloud run"
above, by signing in locally and refreshing the Browserless profile.

A run that exits 2 with `[AUTH EXPIRED]`, or reports that the browser has no calendar or mail page
open while the container has been running for weeks, means the burner session has expired or been
signed out. Open the web VNC through the tunnel, sign in again, navigate to `https://calendar.google.com/`
and `https://mail.google.com/`, leave both tabs open, and re-run the driver. Nothing in the driver
or the container signs in for you, and the container keeps running throughout.

A signed-out browser redirects both URLs to `workspace.google.com`, so a run against a container
whose burner has never signed in, or whose earlier tabs redirected before sign-in, reports
`no-calendar-target` or `no-mail-target` and exits 2.
