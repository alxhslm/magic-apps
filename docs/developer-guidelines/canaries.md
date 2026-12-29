# The canaries

Google can change what it sends without telling anyone. A unit test uses a saved copy, so it keeps
passing after Google moves. Only a run against Google itself shows that this project's code no
longer matches what Google sends back.

The canaries run the apps' own parsing code against Google itself, signed in as a test account.
When Google breaks something this project relies on, a canary run fails and the project finds out
before a user reports a bug.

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

The check fetches what Google sends back from inside a page already signed in to Google, over the
Chrome DevTools Protocol, and passes it straight to the same code the app uses to read it. A driver
outside that folder decides which browser holds the page and how the fetch reaches it.

A check prints a table with one row per property the app relies on, marked pass, skip or fail. The
module's header comment says what the check verifies and what it keeps private. Read it before
trusting, changing or extending a check.

Neither check gates a pull request. Google changes its side independently of any commit here, so a
red run means Google moved. Run the checks after changing a parser, when sync health is in doubt,
or on a schedule.

The [`running-the-canaries`](../../.agents/skills/running-the-canaries/SKILL.md) skill covers the
check modules and their unit tests. The DOM drift canary in `tools/dom-drift.mjs` is a separate
check over the apps' markup, covered in
[`dom-labels.md`](../shared/dom-labels.md#drift-canary).

## What a failure means

A failed row means Google's answer no longer matches what the app's parser expects. Fix the app,
not the canary. Each module's header comment names the parser it loads, and the failing row names
what moved.

A skipped row is coverage, not drift. It means the window or the account held nothing of that
shape. A pass on a calendar with no recurring events or an empty inbox shows only that Google's
answers still decode; the row's detail names what was missing.

A run that never reached a signed-in page, or never reached Google, is not a verdict on the feed. It
reports a reason such as `auth-expired` or a transport error instead of a failed row.

## What to do about it

- **A failed row:** compare the row with the app source it names, fix the parser, and re-run.
- **A skipped row:** the window or the account held nothing of that shape; the row's detail names
  what was missing.
- **A session that has expired:** sign the test account in again at the calendar and mail pages,
  then re-run.
- **A browser that does not answer:** start the browser or check its debug port, then re-run.

## Exit codes

| Exit | Reason               | What it means                                                                  |
| :--- | :------------------- | :----------------------------------------------------------------------------- |
| 0    | `passed`             | Every row passed or skipped against the signed-in feed.                        |
| 1    | `failed`             | A row failed; compare it with the app's parser.                                |
| 1    | `http-error`         | A feed answer was not the feed; compare it with the app's parser.              |
| 1    | `json-parse`         | The calendar answer was not JSON, so no check could run on it.                 |
| 2    | `auth-expired`       | A request reached Google without a signed-in session. Sign in again.           |
| 2    | `no-calendar-target` | The browser has no `calendar.google.com` page open.                            |
| 2    | `no-mail-target`     | The browser has no `mail.google.com` page open.                                |
| 2    | `cdp-unreachable`    | Nothing answered CDP; the browser the driver points at is stopped or starting. |
| 2    | `cdp-socket`         | A page socket never opened or stopped answering: the browser is stuck.         |

Each check returns a code with its reason: a failed row is 1, and a run that never reached a
signed-in page is 2 even when nothing failed.

## Privacy

Every check evaluates what Google sends back **in memory**:

- **No disk writes and no caching.** No answer or parsed record is saved to disk or to a fixture,
  and the response is discarded once it has been read.
- **No content in the output.** Nothing prints an event title, summary, description, attendee
  address or meeting link, or a message subject, sender, snippet or address. Only counts, array
  lengths, index positions, data types and field names are printed.
- **No page titles either.** Google puts the signed-in account's address in a page title, so a run
  names a page by its URL host; `targetMatch` matches a title without printing it.
- **A test account only.** Run against a dedicated test account, never a primary personal profile.
  Its address stays out of tracked files, commit messages and these docs. `pnpm run privacy` fails
  on any tracked or staged file holding a term from the gitignored `.sensitive-terms` list, and
  sweeps a commit message for an address outside the known synthetic domains. It does not sweep
  tracked files for addresses, because fixtures invent ones that look real, so keep
  `.sensitive-terms` current.

## What the canaries cannot cover

- **The app's own plumbing.** A check reads a feed and runs a parser. It does not exercise the
  partition's session fetch, `observeSyncState` and `observeCalendarIds` in `calendar-sync-state.ts`
  and `calendar-identity.ts`, which watch a partition's requests to learn the account and its sync
  state. The running app and the unit tests cover those.
- **Sign-in.** No check authenticates. Each attaches to a page someone has already signed in and
  reports an expired session rather than signing in again.
- **Hosted GitHub Actions runners.** Both feeds need an active signed-in browser session, so they
  cannot be fetched from an unauthenticated cloud runner.
