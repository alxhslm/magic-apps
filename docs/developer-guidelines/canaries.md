# Live canaries

The canaries hand Google's live responses to the logic the apps ship, and hand the live pages the
stylesheets the apps inject. Seven checks read the feeds: five against the calendar page and two
against the mail page. Two read the injected stylesheets, one per app. A change on Google's side
reaches this project as a failing check rather than as a bug report; unit test fixtures pin what the
parsers do with saved responses, and only a live run says the live responses still look like them.

Google versions neither its feed format nor its page markup for this project. A parser or a
stylesheet rule can be right about every saved response and still break in the app the day a field
or a selector moves, and only asking Google while signed in says whether it has.

```mermaid
flowchart LR
    W["GitHub Actions, weekly or dispatched"] -->|"cloud session, signed in through 1Password"| B["Browserless cloud browser"]
    B --> P["calendar.google.com and mail.google.com, opened by --open-pages"]
    H["tools/canary/run.mjs on your machine"] -->|"CDP, 127.0.0.1:9222"| L["local Chrome, signed in as the burner"]
    L --> Q["calendar.google.com and mail.google.com, opened by --open-pages"]
    P --> K["the checks in tools/canary/checks/"]
    Q --> K
    K --> R["one table per check and a combined outcome"]
```

| Check               | Module                                        | Measured against                                                          |
| :------------------ | :-------------------------------------------- | :------------------------------------------------------------------------ |
| Calendar sync       | `tools/canary/checks/calendar-sync.mjs`       | [`calendar-decoder.ts`](../../apps/magical/src/calendar-decoder.ts)       |
| Calendar poller     | `tools/canary/checks/calendar-poller.mjs`     | [`calendar-poller.ts`](../../apps/magical/src/calendar-poller.ts)         |
| Recurrence          | `tools/canary/checks/calendar-recurrence.mjs` | [`calendar-recurrence.ts`](../../apps/magical/src/calendar-recurrence.ts) |
| Invitations         | `tools/canary/checks/calendar-invites.mjs`    | [`calendar-decoder.ts`](../../apps/magical/src/calendar-decoder.ts)       |
| Google Tasks        | `tools/canary/checks/calendar-tasks.mjs`      | [`tasks-decoder.ts`](../../apps/magical/src/tasks-decoder.ts)             |
| Gmail Atom          | `tools/canary/checks/gmail-atom.mjs`          | [`atom-poller.ts`](../../apps/magimail/src/atom-poller.ts)                |
| Gmail categories    | `tools/canary/checks/gmail-categories.mjs`    | [`atom-poller.ts`](../../apps/magimail/src/atom-poller.ts)                |
| Gmail stylesheet    | `tools/canary/checks/magimail-css.mjs`        | [`css.ts`](../../apps/magimail/src/css.ts)                                |
| Calendar stylesheet | `tools/canary/checks/magical-css.mjs`         | [`calendar-css.ts`](../../apps/magical/src/calendar-css.ts)               |

## How a check works

Each check lives in its own module under `tools/canary/checks/`, with its unit tests beside it, and
runs in plain Node. It loads its app's production module from the build the app ships, with Electron
stubbed, so a check needs no app running, and the code it loads is what the app runs rather than a
copy of its rules. A feed check fetches the live answer from inside a page that is already signed
in, over the Chrome DevTools Protocol, and hands the answer straight to the production parser; a
stylesheet check injects the production sheet into that page and reads the result back.

The driver in `tools/canary/run.mjs` runs every check against one signed-in browser: either a
Browserless cloud session, signed in fresh as the test account on each run through 1Password, or a
Chrome or Chromium on this machine that it is pointed at with `--endpoint`. The weekly GitHub
Actions workflow uses the cloud session; a person runs the local one. The Browserless adapter is
`tools/canary/browserless/browserless.mjs`, the cloud sign-in is
`tools/canary/browserless/sign-in.mjs` and the local browser's is
`tools/canary/local-browser.mjs`. Three checks read the calendar sync feed, and they share one read
of it, so they judge the same answer rather than three moments either side of a Google change.

A check reports rows, one per property it pins, and prints a table with a pass, skip or fail in each.
The module's header comment states what the check verifies and the privacy properties it keeps; read
it before trusting, changing or extending a check.

`tools/wire-canary.mjs` is the Magical-app driver for a running Magical, and the
[`running-the-canaries`](../../.agents/skills/running-the-canaries/SKILL.md) skill is the procedure
for running the checks and seeding a calendar. The DOM drift canary in `tools/dom-drift.mjs` is a
separate check over the apps' markup, covered in
[`dom-labels.md`](../shared/dom-labels.md#drift-canary).

## What a failure means

A failed row says Google's answer or page no longer matches what the app expects. The fix belongs in
the app, not in the canary, and the driver prints the source file beside the failing row: the
production module the check loaded. A row that reports the production module throwing names the
same place.

A stylesheet row fails for one of two reasons, and both read as `drift`: a rule group no longer
holds the computed style it sets, or a cropped region differs from its baseline. The row that failed
names the rule group, so the selector that stopped matching is the first thing to look at. A
baseline difference is only drift once you have ruled out the other causes, which are listed under
"Stylesheet baselines".

A row that skips is coverage, not drift. It says the window, the account or the page held nothing of
that shape, which is why a pass on an unseeded calendar or an empty inbox shows the feeds still
decode rather than that their features were exercised. A check that needs something names what to
seed in the row's detail, and the skill says how to seed it.

A run that never reached a signed-in session, or never reached Google, is not a verdict on the wire
format. A signed-out or expired session is reported as `auth-expired`, a page Google has redirected
to its sign-in page as `auth-expired` too, a page that loaded but never finished populating as
`page-not-ready`, and Google's refusal, rate limit or an unreachable Google as `restricted`,
`rate-limited` or `transport-error`, rather than as a failed row; the next step each reason prints
says how to fix the one the driver found. A stylesheet crop with no baseline reports
`baseline-missing` rather than drift or a pass.

Neither canary gates a pull request. Google changes its answers and its pages independently of any
commit in this repository, so a red run means Google moved; run the checks when verifying sync
health, after changing a parser or a stylesheet, or on a schedule.

## Running the driver

The checks load each app's production module from its build, so build the core and both apps first:

```bash
pnpm --filter @magic-apps/core run build
pnpm --filter magical run build
pnpm --filter magimail run build
```

Then run the driver against a cloud browser, or against a Chrome on this machine:

```bash
node tools/canary/run.mjs --cloud --cloud-integration <id> --op-item "Magic Apps/Google" --open-pages
node tools/canary/run.mjs --endpoint http://127.0.0.1:9222 --open-pages
```

`--cloud` connects to a Browserless cloud browser instead of a CDP endpoint, and takes neither
`--endpoint` nor `--allow-remote-endpoint`. `--cloud-integration` names the 1Password integration
connected to Browserless and `--op-item` the burner's 1Password login item as `Vault/Item`; the
`BROWSERLESS_INTEGRATION_ID` and `CANARY_OP_ITEM` environment variables answer for both when the
flags are left out. The weekly workflow passes both flags, `--open-pages` and `--skip-css`; the
local run is "Local browser" below.

`--skip-css` leaves the two stylesheet checks out of the run, so the other seven still run on a
machine that has no baselines. The weekly workflow passes it, because the baselines are a property
of one machine's Chromium and viewport and are never committed; a run on the machine that recorded
them does not.

`--open-pages` applies to both paths. Every check attaches to a page already open in the browser and
never opens one itself, so this is what creates the calendar and mail pages in a cloud session that
starts with no tabs, or in a local browser that has not been to both yet. It opens only the page that
is missing, waits for each opened page to report `document.readyState` as `complete`, and leaves a
page that is already there alone. Without it, a missing page is reported as `no-calendar-target` or
`no-mail-target`.

`--endpoint <url>` points at another CDP endpoint (default `http://127.0.0.1:9222`). An endpoint on
another host is refused unless `--allow-remote-endpoint` is passed, because reaching a CDP endpoint
means controlling the browser behind it. `--help` prints every flag.

### Cloud browser

The weekly run uses a Browserless cloud browser. `.github/workflows/canary.yml` runs every Monday at
06:17 UTC and can be dispatched by hand; it never runs on a pull request, because Google changes
its answers independently of any commit. It builds the core and both apps, then runs

```bash
node tools/canary/run.mjs --cloud --cloud-integration <id> --op-item "Magic Apps/Google" --open-pages --skip-css
```

The workflow passes `--skip-css` because a runner holds no stylesheet baselines; the section above
covers what it leaves out. The driver's output is written into the job summary. Exit 1 and exit 2
both fail the job, so the failure email fires either way, and the summary names which one it was: a
check that failed wants the app source beside it, and a run that was not judged wants the reason
and the step that answers it. Exit 1 also opens an issue labelled `canary`, or comments on the open
one, and a later passing run closes it; exit 2 opens no issue, so a lapsed session never looks
like drift.

A WebSocket connection to the vendor's stealth CDP endpoint (`/stealth` with `emulationOs=macos`
and the 1Password `integrationId`) provisions one browser for the run.
`tools/canary/browserless/browserless.mjs` is the only place that builds the connection URL, and no
line the driver prints holds the vendor's token. The browser is signed in as the burner on every
run by `tools/canary/browserless/sign-in.mjs`; no cloud profile is saved or restored.

Three properties of that endpoint shape the cloud path:

- **There is no `/json/list`.** Browserless hands out the connection itself and keeps no list of
  open tabs to fetch, so the driver asks the browser for its pages with `Target.getTargets` and
  attaches to the one a check needs with `Target.attachToTarget` and `flatten: true`. That page's
  commands go down the same socket carrying the session id the attach answered with.
- **One connection per run.** A second connection would provision a second browser with its own
  session and its own page list, so the whole run shares one socket. The driver sends `Browser.close`
  at the end rather than closing the socket alone, so the vendor's browser ends there instead of
  holding a concurrency slot until its timeout.
- **A fresh browser has no tabs.** `--open-pages` creates `https://calendar.google.com/` and
  `https://mail.google.com/` in the session, waits for each to report `document.readyState` as
  `complete`, and detaches again before the checks run. A page already open in the session is
  reused rather than duplicated.

The vendor ends a cloud session after a limit it sets. A run that outlives it has its browser taken
away, the checks after that report `cloud-session-closed`, and the job exits 2; re-run it by hand
to see whether the limit was the cause.

Those details are the vendor's, not this project's. They were read from `docs.browserless.io`, and
those pages are what to re-read if a session stops answering after a vendor change.

### Signing in to a cloud run

A cloud run signs the burner in fresh on every run, through the 1Password service account connected
to Browserless. A saved profile is not used. Google binds a session to the browser that signed in
(Device Bound Session Credentials), so cookies captured from another browser land on Google's
account chooser instead of opening the calendar or mail; the same is true for cookies saved from an
earlier cloud session. Signing in inside the run's own browser is what keeps the session usable.

The flow in `tools/canary/browserless/sign-in.mjs` runs in one page of the session:

1. Open `https://accounts.google.com/` and fill the email field with `Browserless.loadSecret`
   against `op://<Vault>/<Item>/username`.
2. On the password page, fill the password the same way and submit.
3. Google's 2-Step Verification defaults to a push prompt. The flow picks **Get a verification code
   from the Google Authenticator app** and fills `op://<Vault>/<Item>/one-time password` into the
   code field. `loadSecret` types that field as its raw otpauth value rather than a 6-digit code, so
   the flow derives the code in the page with `crypto.subtle` and writes it back into the field. The
   secret and the code never leave the page; the script returns only whether a 6-digit code was
   written.
4. Once the page has left Google's sign-in flow, call `Browserless.clearSecrets` so the checks can
   read the pages again, and close the sign-in page.

The connection uses Browserless's `/stealth` route with `emulationOs=macos` because Google refuses
a sign-in from an automation-controlled browser on the plain `/chromium` route with a Linux
identity ("This browser or app may not be secure"). The 1Password service account needs a **Login**
item with a website, a username, a password and a one-time-password (TOTP) field; the item's
`Vault/Item` path is what `--op-item` / `CANARY_OP_ITEM` names.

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
burner's session between runs, and it holds that account's cookies, so treat it the way any browser
profile signed in as the burner is treated.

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

Each check runs at a fixed viewport with an emulated colour scheme, and switches transitions and
animations off for the length of the pass. The page has to be in front for its layout to follow the
emulated metrics, so a check brings its tab forward and the driver puts whichever page was in front
back afterwards. The probe sheet, the viewport override and the emulated media are removed in a
`finally`, so the browser is left as it was found.

Computed styles cover the rule groups. A crop covers what computed styles do not name: a PNG of a
stable region, with no timestamp, unread count, avatar or ad in it. Baselines live outside the repo,
at `/var/lib/canary/css-baseline` by default and overridable with `--css-baseline-dir`, because a
crop is a property of the machine's Chromium and viewport rather than of the branch. The directory
carries a `RECORDED` note with the date and description of each crop, written when a baseline is
recorded or adopted.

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
| 2    | `cloud-session-closed` | A cloud session that was open ended mid-run: the vendor ended it.                                                |
| 2    | `no-calendar-target`   | The browser has no `calendar.google.com` page open.                                                              |
| 2    | `no-mail-target`       | The browser has no `mail.google.com` page open.                                                                  |
| 2    | `page-not-ready`       | The calendar list or the mail or calendar page view never finished populating. Reload it, or check the session.  |
| 2    | `baseline-missing`     | A visual baseline has never been recorded on this machine; look at the page and record it, or pass `--skip-css`. |

The next step each reason prints is the one for the browser the run used. Locally that means
signing in or opening the page in that browser; under `--cloud` it means checking the 1Password
service account and login item in Browserless, and a missing page means passing `--open-pages`.

The closing lines count what every check ran and skipped, and then the same counts per check, so a
skip can be traced to the feed or rule group that earned it. Seed the scenarios the
`running-the-canaries` skill names, leave unread mail in the burner inbox, and record the stylesheet
baselines before reading a pass as coverage.

## Privacy

Every check evaluates the live data **strictly in memory**:

- **Zero disk writes and no caching.** No answer or parsed record is saved to disk or to a fixture,
  and the payload is discarded once it has been read. Recording a stylesheet baseline is the one
  deliberate write, and it writes only the cropped regions of the page.
- **No content in the output.** Nothing prints an event title, summary, description, attendee address
  or meeting link, nor a message subject, sender, snippet or address. Only counts, array lengths,
  index positions, data types and field names are printed.
- **No page titles either.** Google puts the signed-in account's address in a page target's title, so
  a run names a page by its URL host, and `--target` matches a title without printing it.
- **A test account only.** Run against a dedicated test account, never a primary personal profile.
  The burner account is a real Google account, so its address stays out of tracked files, commit
  messages and these docs; `pnpm run privacy` refuses a non-synthetic address. The local
  `--user-data-dir` holds that account's cookies, so it is as sensitive as a browser profile on
  your own machine: never export it, commit it or copy it to another account. The cloud path stores
  no cookies on a runner: the sign-in flow only names `op://` fields, and the TOTP code is derived
  inside the page.
- **Session credentials stay in a variable.** A check that has to sign a request reads the session
  cookie over CDP into a local variable and hands it straight to the request that signs with it. It
  is never printed, written to disk or put in an error message, and the account identifiers and API
  keys are read inside the page, so the page's bootstrap data and the account's address never reach
  Node.
- **No baseline in the repo.** The stylesheet checks' crops and baselines live outside the repo, on
  this machine's own path, and are never committed or printed. They hold only a stable region of the
  page's chrome, never a message, timestamp, unread count or avatar; the `RECORDED` note beside them
  carries dates and descriptions, never the account's address.
- **The vendor's token never prints.** `tools/canary/browserless/browserless.mjs` is the only place
  that spells the connection URL holding it, and the driver redacts the token out of every line it
  prints, on the local path as well as the cloud one.

## What the checks cannot cover

- **The app's own plumbing.** A check reads a feed and runs a parser, or injects a sheet into a page.
  None of them exercises the partition's session fetch, `observeSyncState` and `observeCalendarIds`
  in `calendar-sync-state.ts` and `calendar-identity.ts`, which watch a partition's requests through
  `webRequest` to learn the account and its sync state, or the Atom poller's `atom-state` file and
  scheduling. The running app and the unit tests cover those.
- **AppKit vibrancy.** Magical's transparency rules are excluded and reported as a skip, and
  Magimail's are only checked as computed `background-color`, because a browser driven over CDP has
  no vibrancy behind the page.
- **State that needs a click.** A check reads the page as it stands and drives no clicks, so anything
  that only exists with a dialog, a dropdown, an open panel or a selected route is reported as a skip
  until that element is on the page.
- **What the app's preload does.** A page the driver attached to runs no app preload, so a rule that
  depends on a mark the preload writes is reported as a skip rather than a pass.
- **Child frames that are cross-origin.** A rule that applies inside a cross-origin child frame is
  only measured where a live child frame carries something the sheet styles, and skips otherwise.
- **Sign-in.** The cloud run's driver signs the burner in through 1Password before the checks
  start; the checks themselves never authenticate. Each attaches to a page already signed in and
  reports an expired session rather than signing in again, and neither feed can be fetched from an
  unauthenticated runner. A local browser is signed in by hand.
