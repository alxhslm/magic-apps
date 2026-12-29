# The canaries

Google can change an answer or a page without telling anyone. A unit test uses a saved answer, so
it keeps passing after Google moves. Only a run against Google itself shows that this project's
code no longer matches what Google sends.

The canaries run the apps' own parsing code against Google itself, signed in as a test
account. When Google breaks something this project relies on, a canary run fails and the project
finds out before a user reports a bug.

```mermaid
flowchart LR
    C["Checks we run<br/>the apps' own parsers"] -->|"asks the page over CDP"| B["Browser"]
    B --- S["Google session<br/>test account signed in"]
    B --> G["Google Calendar and Gmail"]
    C --> R["Pass, drift, or could not run"]
```

| Check      | Module                                  | The app's code it runs                                              |
| :--------- | :-------------------------------------- | :------------------------------------------------------------------ |
| Calendar   | `tools/canary/checks/calendar-sync.mjs` | [`calendar-decoder.ts`](../../apps/magical/src/calendar-decoder.ts) |
| Gmail Atom | `tools/canary/checks/gmail-atom.mjs`    | [`atom-poller.ts`](../../apps/magimail/src/atom-poller.ts)          |

## How a check works

Each check is a module under `tools/canary/checks/`, with its unit tests beside it, and runs in
plain Node. It loads the app's parser from the app's build, with Electron stubbed. No app has to be
running, and the parser under test is the code the app ships.

The check asks a page already signed in to Google for what Google sends back, over the Chrome
DevTools Protocol, and passes it straight to the same code the app uses to read it. A check never
opens a page or signs in; it attaches to a page the browser already has.

The driver in `tools/canary/run.mjs` runs every check against one signed-in browser. The browser is
either a Browserless cloud session, which signs the test account in fresh through 1Password on each
run, or a Chrome or Chromium on your machine that the driver is pointed at with `--endpoint`. The
weekly GitHub Actions workflow uses the cloud session; a person runs the local one.

A check prints a table with one row per property the app relies on, marked pass, skip or fail. The
module's header comment says what the check verifies and what it keeps private. Read it before
trusting, changing or extending a check.

Neither check gates a pull request. Google changes its side independently of any commit here, so a
red run means Google moved. Run the checks after changing a parser, when sync health is in doubt, or
on the weekly schedule.

## What a failure means

A failed row means Google's answer no longer matches what the app's parser expects. Fix the app, not
the canary. The driver prints the app source that owns the parser beside the failing row. A row that
reports the parser throwing names the same file.

A skipped row is coverage, not drift. It means the window, the account or the page held nothing of
that shape. A pass on a calendar with no recurring events or an empty inbox shows only that Google's
answers still decode; the row's detail names what was missing.

A run that never reached a signed-in page, or never reached Google, is not a verdict on the feed. It
reports a reason instead of a failed row: `auth-expired` when Google sent the session to sign in,
`no-calendar-target` or `no-mail-target` when the browser lacks the page, `cdp-unreachable` or
`cdp-socket` when the browser did not answer, and `cloud-session-closed` when the vendor ended the
session mid-run. The reason's next step says how to fix it.

## What to do about it

- **A failed row:** compare the row with the app source it names, fix the parser, and re-run.
- **A skipped row:** the window, the account or the page held nothing of that shape; the row's
  detail names what was missing.
- **`auth-expired`:** sign the test account in again at the calendar and mail pages. A cloud run
  keeps nothing between runs, so check the 1Password service account and its login item instead;
  see [Signing in to a cloud run](#signing-in-to-a-cloud-run).
- **A missing page:** pass `--open-pages`, or open the page in the local browser and re-run.
- **A browser or session that does not answer:** check the browser or endpoint and re-run; on a
  cloud run, check the session in the Browserless dashboard.

## Running the driver

The checks load each app's own module from its build, so build the core and both apps first; the
[`running-the-canaries`](../../.agents/skills/running-the-canaries/SKILL.md) skill has the commands.
Then run the driver:

```bash
node tools/canary/run.mjs --cloud --cloud-integration <id> --op-item "<Vault>/<Item>" --open-pages
node tools/canary/run.mjs --endpoint http://127.0.0.1:9222 --open-pages
```

`--cloud` uses a Browserless cloud browser instead of a CDP endpoint, and takes neither
`--endpoint` nor `--allow-remote-endpoint`. `--cloud-integration` names the 1Password integration
connected to Browserless and `--op-item` the test account's login item as `Vault/Item`; the
`BROWSERLESS_INTEGRATION_ID` and `CANARY_OP_ITEM` environment variables answer for both when the
flags are left out. The weekly workflow passes both flags and `--open-pages`.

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

A single WebSocket connection to Browserless's stealth CDP endpoint provisions one browser for the
run. `tools/canary/browserless/browserless.mjs` is the only place that builds the connection URL,
and no line the driver prints holds the vendor's token. `tools/canary/browserless/sign-in.mjs` signs
the test account in on every run; no cloud profile is saved or restored.

Three properties of that endpoint shape the cloud path:

- **There is no `/json/list`.** Browserless hands out the connection itself, so the driver asks the
  browser for its pages with `Target.getTargets` and attaches to the page a check needs.
- **One connection per run.** A second connection would provision a second browser, so the whole run
  shares one socket. The driver closes the vendor's browser at the end rather than leaving it to
  hold a session slot until its timeout.
- **A fresh browser has no tabs.** `--open-pages` creates the calendar and mail pages, waits for
  each to load, and leaves a page already open alone.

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

### Exit codes

| Exit | Reason                 | What it means                                                                                            |
| :--- | :--------------------- | :------------------------------------------------------------------------------------------------------- |
| 0    | `passed`               | Every check passed against the signed-in feeds.                                                          |
| 1    | `failed`, `http-error` | A check failed, or Google's answer was not what the app expects; compare it with the app's parser.       |
| 1    | `json-parse`           | The calendar answer was not JSON, so no check could run on it.                                           |
| 2    | `auth-expired`         | A request reached Google without a signed-in session. Sign in again.                                     |
| 2    | `cdp-unreachable`      | Nothing answered CDP; the local browser is stopped or still starting, or the cloud session never opened. |
| 2    | `cdp-socket`           | A page socket never opened or stopped answering: the browser is stuck.                                   |
| 2    | `cloud-session-closed` | A cloud session that was open ended mid-run: the vendor ended it.                                        |
| 2    | `no-calendar-target`   | The browser has no `calendar.google.com` page open.                                                      |
| 2    | `no-mail-target`       | The browser has no `mail.google.com` page open.                                                          |

The driver exits with the combined code: a failed check exits 1, and a run that never reached a
signed-in page exits 2 unless another check failed. The next step each reason prints is the one for
the browser the run used.

The closing lines count what every check ran and skipped, and then the same counts per check, so a
skip can be traced to the feed that earned it, and the row's detail names what was missing.

## Privacy

Every check evaluates what Google sends back **in memory**:

- **No disk writes and no caching.** No answer or parsed record is saved to disk or to a fixture, and
  the response is discarded once it has been read.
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
- **The vendor's token never prints.** `tools/canary/browserless/browserless.mjs` is the only place
  that spells the connection URL holding it, and the driver redacts the token out of every line it
  prints, on the local path as well as the cloud one.

## What the canaries cannot cover

- **The app's own plumbing.** A check reads a feed and runs a parser. It does not exercise the
  partition's session fetch, `observeSyncState` and `observeCalendarIds` in `calendar-sync-state.ts`
  and `calendar-identity.ts`, which watch a partition's requests to learn the account and its sync
  state, or the Atom poller's `atom-state` file and scheduling. The running app and the unit tests
  cover those.
- **Sign-in.** The cloud run's driver signs the test account in through 1Password before the checks
  start; the checks themselves never authenticate. Each attaches to a page already signed in and
  reports an expired session rather than signing in again. A local browser is signed in by hand.
