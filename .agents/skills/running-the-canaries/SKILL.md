---
name: running-the-canaries
description: Check that Google's live responses still pass each app's parsing logic. Use after changing a parser or when a live Google answer is suspected of drift.
---

# Running the canaries

[`docs/developer-guidelines/canaries.md`](../../../docs/developer-guidelines/canaries.md) is the
reference: it says what the canaries are for, how a check works, what a failed or skipped row means,
the exit codes, privacy and what the checks cannot cover. Each check module in `tools/canary/checks/`
states what it verifies.

## Unit tests

```bash
pnpm run test                                  # the whole suite, including the canary tests
pnpm exec vitest run tools/canary              # only the canary modules
```

## Build what the checks load

Each check module loads its app's parser from that app's build, so build the core and both apps
first:

```bash
pnpm --filter @magic-apps/core run build
pnpm --filter magical run build
pnpm --filter magimail run build
```

The tests that load the built decoder and poller run only when those builds are present, so building
first is what makes them run.

## The check modules

This branch ships the two check modules and their unit tests. Nothing here drives them against a
browser, and no command runs a check end to end: a driver calls one module with a page already open
and signed in to Google, and neither module starts a browser or signs in.

- **Calendar sync.** `runWireCanary({ transport, decoder, rangeDays, log, logError })` in
  `tools/canary/checks/calendar-sync.mjs` returns `{ exitCode, checks, reason }`. `decoder` comes
  from `loadCalendarDecoder()` in the same module. `transport` comes from
  `createCdpTransport({ endpoint, targetMatch })`, which reaches a page already open on
  `calendar.google.com` over CDP and reads the sync feed from it.
- **Gmail Atom.** `runAtomCanary({ transport, poller, log, logError })` in
  `tools/canary/checks/gmail-atom.mjs` has the same shape. `poller` comes from `loadAtomPoller()` in
  the same module. `transport` comes from `createAtomTransport({ endpoint, targetMatch })`, which
  reaches a page already open on `mail.google.com`.

Both modules print each row and the verdict to the `log` and `logError` they are handed, and return
the exit code and reason for the driver to act on. A 401 or a sign-in page is reported as
`auth-expired`.

## Read the result

- **Fail** means Google's answer no longer matches what the app's parser expects. Compare the row
  with the parser the module's header comment names, and fix the app, not the canary.
- **Skip** means the date window or the account held nothing of that shape. It is missing coverage,
  not drift; the row's detail says what was missing.
- **Exit code 2** means the run never reached a signed-in page or Google. It is not a verdict on the
  feed; the reason names what to fix and re-run.
