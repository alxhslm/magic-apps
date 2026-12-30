# The canaries

Google can change what it sends, or the pages and stylesheets it serves, without telling anyone. A
unit test uses a saved copy, so it keeps passing after Google moves. Only a run against Google
itself shows that this project's code no longer matches what Google sends back.

The canaries run the apps' own parsing and styling code against Google itself, signed in as a
test account. When Google breaks something this project relies on, a canary run
fails and the project finds out before a user reports a bug.

```mermaid
flowchart LR
    C["Checks we run<br/>the apps' own parsers and stylesheets"] -->|"asks the page over CDP"| B["Browser"]
    B --- S["Google session<br/>test account signed in"]
    B --> G["Google Calendar and Gmail"]
    C --> R["Pass, drift, or could not run"]
```

| Check               | Module                                        | The app's code it runs                                                    |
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

Each check is a module under `tools/canary/checks/`, with its unit tests beside it, and runs in
plain Node. It loads the app's own module from the app's build, with Electron stubbed. No
app has to be running, and the code under test is the code the app ships.

A check asks a page already signed in to Google for what Google sends back, over the Chrome DevTools
Protocol, and passes it straight to the same code the app uses to read it. A stylesheet check injects
the stylesheet the app injects into that page and reads back the computed styles and a cropped
region. A check never opens a page or signs in; it attaches to a page the browser already has.

The driver in `tools/canary/run.mjs` runs every check against one signed-in browser. The browser is
either a Browserless cloud session, which signs the test account in fresh through 1Password on each
run, or a Chrome or Chromium on your machine that the driver is pointed at with `--endpoint`. The
weekly GitHub Actions workflow uses the cloud session; a person runs the local one.

A check prints a table with one row per property the app relies on, marked pass, skip or fail. The
module's header comment says what the check verifies and what it keeps private. Read it before
trusting, changing or extending a check.

Neither check gates a pull request. Google changes its side independently of any commit here, so a
red run means Google moved. Run the checks after changing a parser or a stylesheet, when sync health
is in doubt, or on the weekly schedule.

## What a failure means

A failed row means Google's answer or page no longer matches what the app expects. Fix the app, not
the canary. The driver prints the app source that owns the check beside the failing row, and a row
that reports the app's own module throwing names the same file.

A stylesheet row fails for one of two reasons, and both read as `drift`: a rule group no longer
holds the computed style it sets, or a crop differs from its baseline. The row names the rule
group, so start with the selector that stopped matching. Treat a crop difference as drift only once
you have ruled out the other causes listed under [Stylesheet baselines](#stylesheet-baselines).

A skipped row is coverage, not drift. It means the window, the account or the page held nothing of
that shape. A pass on a calendar with no recurring events or an empty inbox shows only that
Google's answers still decode and the stylesheets still apply; the row's detail says what was
missing.

A run that never reached a signed-in page, or never reached Google, is not a verdict on Google's answers or pages. It reports a reason instead of a failed row, such as `auth-expired`, `page-not-ready`,
`restricted`, `rate-limited`, `transport-error`, `cdp-unreachable`, `cloud-session-closed`,
`no-calendar-target` or `no-mail-target`. A crop with no baseline reports `baseline-missing`, never
drift and never a pass.

## What to do about it

- **A failed row:** compare the row with the app source it names, fix the parser or stylesheet, and
  re-run.
- **A skipped row:** the account or the window holds nothing of that shape. A check's row says what
  was missing.
- **`drift`:** find the rule group named in the row. If only a crop differs, open the baseline and
  the fresh `<name>.now.png` beside it before deciding whether the app or the baseline is wrong.
- **`auth-expired`:** sign the test account in again at the calendar and mail pages. A cloud run
  keeps nothing between runs, so check the 1Password service account and its login item instead;
  see [Signing in to a cloud run](#signing-in-to-a-cloud-run).
- **`page-not-ready`:** reload the page and let it finish loading, then re-run. On a cloud run,
  re-run and check the session.
- **A missing page:** pass `--open-pages`, or open the page in the local browser and re-run.
- **`baseline-missing`:** look at the page, then record the baseline. Pass `--skip-css` on a machine
  that has none and should not record any.
- **A browser or session that does not answer:** check the browser or endpoint and re-run; on a
  cloud run, check the session in the Browserless dashboard.

## Running the driver

The checks load each app's own module from its build, so build the core and both apps first; the
[`running-the-canaries`](../../.agents/skills/running-the-canaries/SKILL.md) skill has the commands.
Then run the driver:

```bash
node tools/canary/run.mjs --cloud --cloud-integration <id> --op-item "<Vault>/<Item>" --open-pages --skip-css
node tools/canary/run.mjs --endpoint http://127.0.0.1:9222 --open-pages
```

`--cloud` uses a Browserless cloud browser instead of a CDP endpoint, and takes neither
`--endpoint` nor `--allow-remote-endpoint`. `--cloud-integration` names the 1Password integration
connected to Browserless and `--op-item` the test account's login item as `Vault/Item`; the
`BROWSERLESS_INTEGRATION_ID` and `CANARY_OP_ITEM` environment variables answer for both when the
flags are left out. The weekly workflow passes both flags, `--open-pages` and `--skip-css`, because
a runner holds no stylesheet baselines.

`--skip-css` leaves the two stylesheet checks out of the run, so the other seven still run on a
machine without baselines.

`--open-pages` works on both paths. Every check attaches to a page already open in the browser, so
this creates the calendar and mail pages when the browser lacks them. It opens only what is missing
and waits for the new page to load. Without it, a missing page is reported as `no-calendar-target`
or `no-mail-target`.

`--endpoint <url>` points at a local browser's debug port (default `http://127.0.0.1:9222`). An
endpoint on another host is refused unless `--allow-remote-endpoint` is passed, because reaching it
means controlling the browser behind it. `--help` prints every flag.

### Cloud browser

The weekly run uses a Browserless cloud browser. `.github/workflows/canary.yml` runs every Monday at
06:17 UTC and can be dispatched by hand. It never runs on a pull request, because Google changes its
answers independently of any commit. It builds the core and both apps, then runs the cloud command
above through `tools/canary/ci.sh`.

The driver's output is written into the job summary. Exit 1 and exit 2 both fail the job; the
summary names which one it was. Exit 1 also opens an issue labelled `canary`, or comments on the one
already open, and a later passing run closes it. Exit 2 opens no issue, so an expired session never
looks like drift.

A single WebSocket connection provisions one Browserless browser for the whole run.
`tools/canary/browserless/browserless.mjs` is the only place that builds the connection URL, and no
line the driver prints holds the vendor's token. Browserless exposes no `/json/list`, so the driver
asks the browser for its pages over that socket and attaches to the page a check needs. It closes
the browser at the end rather than leaving it to hold a session slot until its timeout.
`tools/canary/browserless/sign-in.mjs` signs the test account in on every run; no cloud profile is
saved or restored.

The vendor ends a cloud session after a limit it sets. A run that outlives it loses its browser; the
checks after that report `cloud-session-closed` and the job exits 2. Re-run it by hand to see
whether the limit was the cause.

### Signing in to a cloud run

A cloud run signs the test account in fresh on every run, through the 1Password service account
connected to Browserless. A saved profile is not used. Google binds a session to the browser that
signed in, so cookies captured from another browser land on Google's account chooser instead of
opening the calendar or mail. Signing in inside the run's own browser keeps the session usable.

The flow in `tools/canary/browserless/sign-in.mjs` runs in one page of the session:

1. Open `https://accounts.google.com/` and fill the email field from `op://<Vault>/<Item>/username`.
2. Fill the password from `op://<Vault>/<Item>/password` and submit.
3. Google's 2-Step Verification defaults to a push prompt. The flow picks the Google Authenticator
   code option, fills `op://<Vault>/<Item>/one-time password` and derives the six-digit code inside
   the page. The secret and the code never leave the page.
4. Once the page has left the Google sign-in flow, the flow clears the secret-fill channels so the
   checks can read the pages again, and closes the sign-in page.

The connection uses Browserless's `/stealth` route with `emulationOs=macos`, because Google refuses
sign-in from the plain `/chromium` route with a Linux identity. The 1Password service account needs
a Login item with a website, a username, a password and a one-time-password field; `--op-item` or
`CANARY_OP_ITEM` names its `Vault/Item` path.

### Local browser

Without `--cloud` the driver attaches to a Chrome or Chromium you started, and nothing about the run
touches the cloud account. Start it with a debug port and a profile directory of its own:

```bash
# macOS
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --remote-debugging-port=9222 --user-data-dir="$HOME/.canary-chrome"
# Linux
chromium --remote-debugging-port=9222 --user-data-dir="$HOME/.canary-chrome"
```

Chrome ignores `--remote-debugging-port` on its default profile directory, so a dedicated
`--user-data-dir` is required. That directory keeps the test account's session between runs and
holds its cookies, so treat it like any browser profile signed in as the test account.

Sign in as the test account at `https://calendar.google.com/` and `https://mail.google.com/` in that
window, then run `node tools/canary/run.mjs --open-pages`. The endpoint defaults to
`http://127.0.0.1:9222`. Neither the driver nor the browser signs in on this path; a 401 or a
sign-in page is reported as `auth-expired`, and the same run succeeds once you sign in in that
window.

### Stylesheet baselines

Both apps restyle Google's pages by injecting a stylesheet. A rule that stops matching does nothing,
so the page goes back to opaque white, chrome that was hidden returns or a panel goes translucent.
The two stylesheet checks inject the app's stylesheet the app injects into the page, read back the
computed styles it sets and compare a cropped region with a saved image.

Each check runs at a fixed viewport with an emulated colour scheme, and switches transitions and
animations off for the pass. The page has to be in front for its layout to follow the viewport, so
each check brings its tab forward and the driver puts the page that was in front back afterwards.
Everything the check changed on the page is removed in a `finally`, so the browser is left as it was
found.

A crop is a PNG of a stable region, with no timestamp, unread count, avatar or ad in it. Baselines
live outside the repo, at `/var/lib/canary/css-baseline` by default and overridable with
`--css-baseline-dir`, because a crop belongs to one machine's Chromium and viewport. The directory
keeps a `RECORDED` note with the date, description and size of each crop.

A missing baseline is reported as `baseline-missing`, never drift and never a pass. Recording is a
deliberate step, separate from checking:

```bash
mkdir -p /var/lib/canary/css-baseline   # once, owned by the user that runs the canary
node tools/canary/run.mjs --record-css-baseline
node tools/canary/run.mjs --record-css-baseline --adopt-css-baseline   # replaces an existing one
```

`--record-css-baseline` records every crop with no baseline and refuses to replace one that exists.
Adopt a new rendering only after opening both images and satisfying yourself it is what the app
should produce; a rule that matched too much looks calm once its baseline was taken while it was
broken. On a difference the check writes the fresh crop as `<name>.now.png` beside the baseline and
never replaces the baseline itself. A Chromium image bump, a different viewport or a page state a
person changed is a reason to adopt a new baseline, not drift in the app.

### Exit codes

| Exit | Reason                 | What it means                                                                                                     |
| :--- | :--------------------- | :---------------------------------------------------------------------------------------------------------------- |
| 0    | `passed`               | Every check passed or skipped against the signed-in pages.                                                        |
| 1    | `failed`, `http-error` | A check failed, or Google's answer was not what the app expects; compare it with the app's source.                |
| 1    | `json-parse`           | The calendar answer was not JSON, so no check could run on it.                                                    |
| 1    | `drift`                | A stylesheet rule no longer holds the computed style it sets, or a crop differs from its baseline.                |
| 1    | `record-refused`       | Recording would have replaced an existing baseline; add `--adopt-css-baseline` to replace it.                     |
| 2    | `auth-expired`         | A request reached Google without a signed-in session. Sign in again.                                              |
| 2    | `restricted`           | Google refused the request for this account, so nothing about Google's answer is known.                           |
| 2    | `rate-limited`         | Google answered HTTP 429; nothing about Google's answer is known either way.                                      |
| 2    | `transport-error`      | A request from the signed-in page never reached Google.                                                           |
| 2    | `page-not-ready`       | The calendar list, or the mail or calendar page view, never finished populating. Reload it, or check the session. |
| 2    | `cdp-unreachable`      | Nothing answered CDP; the local browser is stopped or still starting, or the cloud session never opened.          |
| 2    | `cdp-socket`           | A page socket never opened or stopped answering: the browser is stuck.                                            |
| 2    | `cloud-session-closed` | A cloud session that was open ended mid-run: the vendor ended it.                                                 |
| 2    | `no-calendar-target`   | The browser has no `calendar.google.com` page open.                                                               |
| 2    | `no-mail-target`       | The browser has no `mail.google.com` page open.                                                                   |
| 2    | `baseline-missing`     | No stylesheet baseline is recorded on this machine; record it, or pass `--skip-css`.                              |

The driver exits with the combined code: a failed check exits 1, and a run that never reached a
signed-in page exits 2 unless another check failed. The next step each reason prints is the one for
the browser the run used.

The closing lines count what every check ran and skipped, and then the same counts per check, so a
skip can be traced to the check or rule group that earned it.

## DOM drift

`tools/dom-drift.mjs` is a separate canary for the strong DOM hooks the apps drive Google's controls
through. It resolves each hook with the same page-side resolver the apps use and compares the
control it lands on with the English accessible name, read off a signed-in English account. English
is the oracle only; no matcher reads it, and the tool does not consult the app's label map.

Unlike the checks above, this canary needs a running app with its debug port open, not a signed-in
browser endpoint. It is manual or CI-local and never runs in the weekly job:

```bash
pnpm run magimail:debug                  # CDP on 9222
node tools/dom-drift.mjs --app magimail

pnpm run magical:debug                   # CDP on 9223
node tools/dom-drift.mjs --app magical
```

`--port` overrides the app's default port, and `--target <title substring>` names the account when
more than one view is awake. A control that is not rendered in the current view is reported `skip`,
not `fail`, because reaching a state is not a check: the canary drives the page into the state each
hook needs and then resolves the hook. It selects Gmail rows until the list toolbar's hooks have laid
out and deselects them after, opens read verification threads from search to resolve Gmail's OTP
card hook and displayed code without pressing Copy code, opens and closes the Calendar event chips
that lay out to check the delete hook, scans those chips for an invitation to check the RSVP hooks,
and opens Calendar search to check `Go back`.

It never activates a control it is checking, never creates or edits an event and never changes mail.
A state the page does not offer, such as no event chip, no invitation among the chips, or no
verification card in the read threads, is reported as a `skip`. It checks the Calendar day arrows in
day and week view, routing the view itself, because their names change with the view and a check in
one view says nothing about the other. It needs `pnpm --filter @magic-apps/core run build` for the
shared preamble.

A red run means Google moved something a person has to look at. It is not a merge gate.

## Privacy

Every check evaluates what Google sends back **in memory**:

- **No disk writes and no caching.** No answer or parsed record is saved to disk or to a fixture, and
  the response is discarded once it has been read. Recording a stylesheet baseline is the one
  deliberate write, and it writes only the cropped regions of the page.
- **No content in the output.** Nothing prints an event title, summary, description, attendee address
  or meeting link, or a message subject, sender, snippet or address. Only counts, array lengths,
  index positions, data types and field names are printed.
- **No page titles either.** Google puts the signed-in account's address in a page title, so a run
  names a page by its URL host; `--target` matches a title without printing it.
- **A test account only.** Run against a dedicated test account, never a primary personal profile.
  Its address stays out of tracked files, commit messages and these docs. `pnpm run privacy` fails
  on any tracked or staged file holding a term from the gitignored `.sensitive-terms` list, and
  sweeps a commit message for an address outside the known synthetic domains. It does not sweep
  tracked files for addresses, because fixtures invent ones that look real, so keep
  `.sensitive-terms` current. A local `--user-data-dir` holds that account's cookies, so never
  export it, commit it or copy it to another account. A cloud run keeps no cookies or profile
  between runs.
- **Session credentials stay in a variable.** A check that has to sign a request reads the session
  cookie over CDP into a local variable and hands it straight to the request that signs with it. It
  is never printed, written to disk or put in an error message, and the account identifiers and API
  keys are read inside the page, so the page's bootstrap data and the account's address never reach
  Node.
- **No baseline in the repo.** The stylesheet checks' crops and baselines live outside the repo, on
  this machine's own path, and are never committed or printed. They hold only a stable region of the
  page's chrome; the `RECORDED` note beside them carries dates and descriptions, never the account's
  address.
- **The vendor's token never prints.** `tools/canary/browserless/browserless.mjs` is the only place
  that spells the connection URL holding it, and the driver redacts the token out of every line it
  prints, on the local path as well as the cloud one.

## What the canaries cannot cover

- **The app's own plumbing.** A check reads what Google sends back and runs the app's own code for
  it, or injects the app's stylesheet into a page. It does not exercise the partition's session
  fetch, `observeSyncState` and `observeCalendarIds` in `calendar-sync-state.ts` and
  `calendar-identity.ts`, which watch a partition's requests to learn the account and its sync
  state. The running app and the unit tests cover those.
- **AppKit vibrancy.** Magical's transparency rules are excluded and reported as a skip, and
  Magimail's are only checked as computed `background-color`, because a browser driven over CDP has
  no vibrancy behind the page.
- **State that needs a click.** A check reads the page as it stands and drives no clicks, so
  anything that only exists with a dialog, a dropdown, an open panel or a selected route is reported
  as a skip until that element is on the page.
- **What the app's preload does.** A page the driver attaches to runs no app preload, so a rule that
  depends on a mark the preload writes is reported as a skip rather than a pass.
- **Child frames that are cross-origin.** A rule that applies inside a cross-origin child frame is
  only measured where a child frame carries something the sheet styles, and skips otherwise.
- **Sign-in.** The cloud run's driver signs the test account in through 1Password before the checks
  start; the checks themselves never authenticate. Each attaches to a page already signed in and
  reports an expired session rather than signing in again. A local browser is signed in by hand.
