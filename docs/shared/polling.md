# Poll cadence

Both pollers run their recurring timer through `PollCadence` in
`packages/core/src/poll-cadence.ts`. An app supplies its intervals and the poll to run; the cadence
owns the timer, the power source, the backoff, suspension, the in-flight guard and the hint debounce.
A change to one of those lands in both apps at once.

## What the cadence owns

- **Timer.** `scheduleNext` cancels any pending timer and arms one after `effectiveIntervalMs`. A round
  that throws still re-arms because the call sits in the app's `finally`.
- **Power source.** Each app reads `powerMonitor.isOnBatteryPower` at startup and switches between the
  mains and battery intervals from its `on-battery` and `on-ac` listeners. A switch re-arms the timer at
  the new interval.
- **Fast mode.** An optional shorter pair of intervals while the app's window is in front. Entering
  fast mode when the interval shortens runs the poll at once rather than waiting out a timer armed at
  the old interval; leaving it re-arms at the background interval.
- **Backoff.** Optional. A failed round doubles the interval, up to eight doublings and the configured
  cap, and a successful round resets it. The app decides what counts as a failed round.
- **Suspension.** `suspend` cancels both timers and makes `scheduleNext` a no-op; `resume` clears the
  state and the app polls or schedules the next round.
- **In-flight guard.** `beginPoll` claims the slot and returns false while a round is running;
  `endPoll` releases it. An app may release early before tail work so a hint is not delayed by it.
- **Clock.** Time and timers come from an injected `PollClock`, so
  `packages/core/tests/poll-cadence.test.ts` drives the cadence by hand instead of with fake globals.

## Hint debounce

A hint says the user's action changed the account, and the poll response stays the source of truth.
Both backends lag the mutation, so `requestHint` waits `POLL_HINT_DELAY_MS` (750 ms) before polling.
Three rules keep a burst of hints cheap without dropping a later one:

- A hint that arrives while one is already queued is collapsed into the queued poll.
- A hint inside `POLL_HINT_COOLDOWN_MS` (3 s) of the last hint-driven poll is deferred to the end of
  the cooldown rather than discarded.
- A hint that comes due while a poll is still running waits out the delay and tries again.

Each app's intervals and what its poll does are in [Magimail unread
counts](../magimail/unread-counts.md#where-the-inputs-come-from) and [Magical calendar
sync](../magical/calendar-sync.md#what-triggers-fetching-new-events).
