---
name: running-the-canaries
description: Run the canaries against a signed-in browser to check that Google's answers and pages still pass each app's own parsers and stylesheets. Use after changing a parser or stylesheet, when sync health is in doubt, or when a Google answer is suspected of drift.
---

# Running the canaries

This is the procedure for running the canaries on this machine.
[`docs/developer-guidelines/canaries.md`](../../../docs/developer-guidelines/canaries.md) is the
reference: it says what the canaries are for, how a check works, what a failed, skipped or
not-judged row means, the two browser paths, the stylesheet baselines, the exit codes, privacy and
what the checks cannot cover. Each check module in `tools/canary/checks/` states what it verifies.
The Browserless cloud run is CI's; [`ci.md`](../../../docs/developer-guidelines/ci.md) covers it.

## Unit tests

```bash
pnpm run test                                  # the whole suite, including the canary tests
pnpm exec vitest run tools/canary              # only the canary modules and driver
```

## Build what the checks load

Each check loads its app's own module from that app's build, so build the core and both apps
first:

```bash
pnpm --filter @magic-apps/core run build
pnpm --filter magical run build
pnpm --filter magimail run build
```

The tests that load the built decoder and poller run only when those builds are present, so building
first is what makes them run.

## Start a local browser and sign in

Start a Chrome, or Chromium, with a debug port and a profile directory of its own:

```bash
# macOS
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --remote-debugging-port=9222 --user-data-dir="$HOME/.canary-chrome"
# Linux
chromium --remote-debugging-port=9222 --user-data-dir="$HOME/.canary-chrome"
```

Chrome ignores `--remote-debugging-port` on its default profile directory, so the dedicated
`--user-data-dir` is required. That directory holds the test account's cookies; treat it like any
browser profile signed in as the test account.

Sign in as the test account at `https://calendar.google.com/` and `https://mail.google.com/` in that
window, and leave both pages open.

## Run the driver

```bash
node tools/canary/run.mjs --endpoint http://127.0.0.1:9222 --open-pages
```

The endpoint defaults to `http://127.0.0.1:9222`, so `node tools/canary/run.mjs --open-pages` is
the same run. `--open-pages` opens whichever of the calendar and mail pages the browser does not
already have and waits for it to load; leave both open and it opens nothing. `--help` lists every
flag, `canaries.md` § Running the driver covers the two browser paths, and § Exit codes lists what
each code and reason means.

The driver does not sign in on this path. A run that exits 2 with `auth-expired` needs the test
account signed in again at both pages in that window, then re-run.

## Record or adopt the stylesheet baselines

The two stylesheet checks compare crops of the live page with baselines kept at
`/var/lib/canary/css-baseline` on this machine. A run without them exits 2 with `baseline-missing`.
Record them once, on purpose, after looking at the page:

```bash
mkdir -p /var/lib/canary/css-baseline
node tools/canary/run.mjs --record-css-baseline
node tools/canary/run.mjs --record-css-baseline --adopt-css-baseline   # replaces an existing one
```

`--css-baseline-dir` points at another directory, and `--skip-css` leaves both stylesheet checks
out of a run that only needs the feeds. `canaries.md` § Stylesheet baselines covers what a crop
holds, why a baseline belongs to one machine, and what to check before adopting a new one.

## Read the result

Each check prints its table, and the closing lines carry the combined outcome: exit 0 when every
check passed, exit 1 when a check failed, and exit 2 when a check never reached a signed-in page or
Google.

- **Fail** means Google's answer or page no longer matches what the app expects. Compare the row
  with the app source named beside it, and fix the app, not the canary.
- **Drift** means a stylesheet rule stopped matching or matched too much, or a crop differs from its
  baseline. Start with the rule group the row names.
- **Skip** means the date window, the account or the page held nothing of that shape. It is missing
  coverage, not drift; the row's detail says what was missing.
