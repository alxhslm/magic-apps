# Live canaries

The canaries hand Google's live responses to the logic the apps ship, so a change on Google's side
reaches this project as a failing check rather than as a bug report. Unit test fixtures pin what the
parsers do with saved responses; only a live run says the live responses still look like them.

Google versions neither its feed format nor its page markup for this project. A parser can be right
about every saved response and still break in the app the day a field moves, and only asking Google
while signed in says whether it has.

```mermaid
flowchart LR
    F["Google's live feed"] -->|"fetched inside a signed-in page over CDP"| C["Check module"]
    C -->|"the answer, unparsed"| P["Production parser, loaded from the app's build"]
    P -->|"counts, types and index positions"| T["Check table"]
```

| Check      | Module                                  | Reads the answer with                                               |
| :--------- | :-------------------------------------- | :------------------------------------------------------------------ |
| Calendar   | `tools/canary/checks/calendar-sync.mjs` | [`calendar-decoder.ts`](../../apps/magical/src/calendar-decoder.ts) |
| Gmail Atom | `tools/canary/checks/gmail-atom.mjs`    | [`atom-poller.ts`](../../apps/magimail/src/atom-poller.ts)          |

## How a check works

Each check lives in its own module under `tools/canary/checks/`, with its unit tests beside it, and
runs in plain Node. It loads its app's production parser from the build the app ships with Electron
stubbed, so a check needs no app running, and the parser it loads is the code the app parses with
rather than a copy of its rules. It fetches the live answer from inside a page that is already
signed in, over the Chrome DevTools Protocol, and hands the answer straight to the parser. A driver
outside that folder decides which browser holds the page and how the fetch reaches it.

A check reports rows, one per property it pins, and prints a table with a pass, skip or fail in each.
The module's header comment states what the check verifies and the privacy properties it keeps; read
it before trusting, changing or extending a check.

`tools/wire-canary.mjs` is the Magical-app driver, which points the calendar check at a running
Magical instance's CDP port. The
[`running-the-canaries`](../../.agents/skills/running-the-canaries/SKILL.md) skill is the procedure
for running the checks and seeding a calendar. The DOM drift canary in `tools/dom-drift.mjs` is a
separate check over the apps' markup, covered in
[`dom-labels.md`](../shared/dom-labels.md#drift-canary).

## What a failure means

A failed row says Google's answer no longer matches what the app's parser expects. The fix belongs in
the app, not in the canary, and the driver prints the source file beside the failing row: the
production module the check loaded. A row that reports the production parser throwing names the same
place.

A row that skips is coverage, not drift. It says the window, the account or the page held nothing of
that shape, which is why a pass on an unseeded calendar or an empty inbox shows the feeds still
decode rather than that their features were exercised. A check that needs something names it in the
row's detail, and the skill says how to seed it.

A run that never reached a signed-in session, or never reached Google, is not a verdict on the wire
format. A signed-out or expired session is reported as `auth-expired` and a browser that never
answered as a transport reason, rather than as a failed row; the next step each reason prints says
how to fix the one the driver found.

Neither canary gates a pull request. Google changes its answers independently of any commit in this
repository, so a red run means the feeds moved; run the checks when verifying sync health, after
changing a parser, or on a schedule.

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

The driver exits with the combined code: a failure in any check exits 1, and a run that never
reached a signed-in page exits 2 unless another check failed.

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
  Its address stays out of tracked files, commit messages and these docs; `pnpm run privacy` refuses
  a non-synthetic address.

## What the checks cannot cover

- **The app's own plumbing.** A check reads a feed and runs a parser. None of them exercises the
  partition's session fetch, `observeSyncState` and `observeCalendarIds` in `calendar-sync-state.ts`
  and `calendar-identity.ts`, which watch a partition's requests through `webRequest` to learn the
  account and its sync state, or the Atom poller's `atom-state` file and scheduling. The running app
  and the unit tests cover those.
- **Sign-in.** No check authenticates. Each attaches to a page someone has already signed in and
  reports an expired session rather than signing in again.
- **Hosted GitHub Actions runners.** Both feeds need an active signed-in browser session and cannot
  be fetched from an unauthenticated cloud runner.
