# Live canaries

Google can change an answer, a page or a stylesheet without telling anyone. A unit test uses a
saved answer, so it keeps passing after Google moves. Only a run against the live services shows
that this project's code no longer matches what Google sends.

The canaries run the apps' own production code against Google's live services, signed in as a test
account. When Google breaks something this project relies on, a canary run fails and the project
finds out before a user reports a bug.

```mermaid
flowchart LR
    F["Google's live feed"] -->|"fetched inside a signed-in page over CDP"| C["Check module"]
    C -->|"the answer, unparsed"| P["Production parser, loaded from the app's build"]
    P -->|"counts, types and index positions"| T["Check table"]
```

| Check      | Module                                  | Runs the app's                                                      |
| :--------- | :-------------------------------------- | :------------------------------------------------------------------ |
| Calendar   | `tools/canary/checks/calendar-sync.mjs` | [`calendar-decoder.ts`](../../apps/magical/src/calendar-decoder.ts) |
| Gmail Atom | `tools/canary/checks/gmail-atom.mjs`    | [`atom-poller.ts`](../../apps/magimail/src/atom-poller.ts)          |

## How a check works

Each check is a module under `tools/canary/checks/`, with its unit tests beside it, and runs in
plain Node. It loads the app's production parser from the app's build, with Electron stubbed. No
app has to be running, and the parser under test is the code the app ships.

The check fetches the live answer from inside a page already signed in to Google, over the Chrome
DevTools Protocol, and passes the answer straight to the parser. A driver outside that folder
decides which browser holds the page and how the fetch reaches it.

A check prints a table with one row per property the app relies on, marked pass, skip or fail. The
module's header comment says what the check verifies and what it keeps private. Read it before
trusting, changing or extending a check.

Neither canary gates a pull request. Google changes its side independently of any commit here, so a
red run means Google moved. Run the checks after changing a parser, when sync health is in doubt,
or on a schedule.

`tools/wire-canary.mjs` is the driver for a running Magical. The
[`running-the-canaries`](../../.agents/skills/running-the-canaries/SKILL.md) skill is the procedure
for running the checks and seeding a calendar. The DOM drift canary in `tools/dom-drift.mjs` is a
separate check over the apps' markup, covered in
[`dom-labels.md`](../shared/dom-labels.md#drift-canary).

## What a failure means

A failed row means Google's answer no longer matches what the app's parser expects. Fix the app,
not the canary. The driver prints the app source that owns the parser beside the failing row. A row
that reports the parser throwing names the same file.

A skipped row is coverage, not drift. It means the window, the account or the page held nothing of
that shape. A pass on an unseeded calendar or an empty inbox shows only that the feeds still
decode; the row's detail says what to seed, and the skill says how to seed it.

A run that never reached a signed-in page, or never reached Google, is not a verdict on the feed. It
reports a reason such as `auth-expired` or a transport error instead of a failed row.

## What to do about it

- **A failed row:** compare the row with the app source it names, fix the parser, and re-run.
- **A skipped row:** seed the shape the row names, using the skill, and re-run for coverage.
- **A session that has expired:** sign the test account in again at the calendar and mail pages,
  then re-run. Nothing needs to be re-seeded.
- **A browser that does not answer:** start the browser or check its debug port, then re-run.

## Exit codes

| Exit | Reason            | What it means                                                                  |
| :--- | :---------------- | :----------------------------------------------------------------------------- |
| 0    | `passed`          | Every row passed or skipped against the signed-in feed.                        |
| 1    | `failed`          | A row failed; compare it with the app's parser.                                |
| 1    | `http-error`      | A feed answer was not the feed; compare it with the app's parser.              |
| 1    | `json-parse`      | The calendar answer was not JSON, so no check could run on it.                 |
| 2    | `auth-expired`    | A request reached Google without a signed-in session. Sign in again.           |
| 2    | `cdp-unreachable` | Nothing answered CDP; the browser the driver points at is stopped or starting. |
| 2    | `cdp-socket`      | A page socket never opened or stopped answering: the browser is stuck.         |

The driver exits with the combined code: a failed check exits 1, and a run that never reached a
signed-in page exits 2 unless another check failed.

## Privacy

Every check evaluates live data **in memory**:

- **No disk writes and no caching.** No answer or parsed record is saved to disk or to a fixture,
  and the payload is discarded once it has been read.
- **No content in the output.** Nothing prints an event title, summary, description, attendee
  address or meeting link, or a message subject, sender, snippet or address. Only counts, array
  lengths, index positions, data types and field names are printed.
- **No page titles either.** Google puts the signed-in account's address in a page title, so a run
  names a page by its URL host; `--target` matches a title without printing it.
- **A test account only.** Run against a dedicated test account, never a primary personal profile.
  Its address stays out of tracked files, commit messages and these docs; `pnpm run privacy` refuses
  a non-synthetic address.

## What the canaries cannot cover

- **The app's own plumbing.** A check reads a feed and runs a parser. It does not exercise the
  partition's session fetch, `observeSyncState` and `observeCalendarIds` in `calendar-sync-state.ts`
  and `calendar-identity.ts`, which watch a partition's requests to learn the account and its sync
  state. The running app and the unit tests cover those.
- **Sign-in.** No check authenticates. Each attaches to a page someone has already signed in and
  reports an expired session rather than signing in again.
- **Hosted GitHub Actions runners.** Both feeds need an active signed-in browser session, so they
  cannot be fetched from an unauthenticated cloud runner.
