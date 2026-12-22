export type PollTimerHandle = ReturnType<typeof setTimeout>;

/** Time and timers, injected so the cadence can be driven without fake globals. */
export interface PollClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): PollTimerHandle;
  clearTimeout(handle: PollTimerHandle): void;
}

/**
 * Delay before a hint-driven poll.
 *
 * Gmail's Atom feed and Calendar's event endpoint both lag the mutation, so a fetch
 * issued the instant the hint arrives tends to return the state before it.
 */
export const POLL_HINT_DELAY_MS = 750;

/** Minimum gap between hint-driven polls, so a burst of hints costs one fetch. */
export const POLL_HINT_COOLDOWN_MS = 3000;

/** Stop doubling here, so a long outage stays under the cap. */
const MAX_BACKOFF_DOUBLINGS = 8;

export interface PollCadenceOptions {
  /** Interval on mains power, in milliseconds. */
  acIntervalMs: number;
  /** Interval on battery, in milliseconds. */
  batteryIntervalMs: number;
  /** The poll a timer runs. */
  poll: () => void;
  /** Cap on the exponential backoff after failed rounds; omit to disable backoff. */
  backoffCapMs?: number;
  /** Mains interval while the app's window is in front; omit for no fast mode. */
  fastAcIntervalMs?: number;
  /** Battery interval while the app's window is in front. */
  fastBatteryIntervalMs?: number;
  clock?: Partial<PollClock>;
}

/**
 * The state machine around a recurring poll: the timer, the power source, the
 * failure backoff, suspension, the in-flight guard and the hint debounce.
 *
 * Both pollers share it so a change to the hint cooldown or the backoff cap cannot
 * land in one app and not the other.
 */
export class PollCadence {
  private readonly poll: () => void;
  private readonly clock: PollClock;
  private readonly backoffCapMs: number | undefined;
  private readonly fastAcIntervalMs: number | undefined;
  private readonly fastBatteryIntervalMs: number | undefined;
  private acIntervalMs: number;
  private batteryIntervalMs: number;
  private timer: PollTimerHandle | null = null;
  private hintTimer: PollTimerHandle | null = null;
  private lastHintPollAt: number | null = null;
  private isOnBattery = false;
  private isSuspended = false;
  private isFast = false;
  private isPolling = false;
  private consecutiveFailures = 0;

  constructor(options: PollCadenceOptions) {
    this.poll = options.poll;
    this.acIntervalMs = options.acIntervalMs;
    this.batteryIntervalMs = options.batteryIntervalMs;
    this.backoffCapMs = options.backoffCapMs;
    this.fastAcIntervalMs = options.fastAcIntervalMs;
    this.fastBatteryIntervalMs = options.fastBatteryIntervalMs;
    this.clock = {
      now: options.clock?.now ?? (() => Date.now()),
      setTimeout: options.clock?.setTimeout ?? ((fn, ms) => setTimeout(fn, ms)),
      clearTimeout: options.clock?.clearTimeout ?? ((handle) => clearTimeout(handle)),
    };
  }

  public get polling(): boolean {
    return this.isPolling;
  }

  public get suspended(): boolean {
    return this.isSuspended;
  }

  /** The wait before the next scheduled poll, after power, fast mode and backoff. */
  public effectiveIntervalMs(): number {
    const base = this.isFast
      ? this.isOnBattery
        ? (this.fastBatteryIntervalMs ?? this.batteryIntervalMs)
        : (this.fastAcIntervalMs ?? this.acIntervalMs)
      : this.isOnBattery
        ? this.batteryIntervalMs
        : this.acIntervalMs;
    if (this.backoffCapMs === undefined || this.consecutiveFailures === 0) return base;
    const doublings = Math.min(this.consecutiveFailures, MAX_BACKOFF_DOUBLINGS);
    return Math.min(base * 2 ** doublings, this.backoffCapMs);
  }

  /** Arms the next poll, replacing any timer already pending. */
  public scheduleNext(): void {
    this.clearTimer();
    if (this.isSuspended) return;
    this.timer = this.clock.setTimeout(() => {
      this.timer = null;
      this.poll();
    }, this.effectiveIntervalMs());
  }

  /** Cancels the pending poll without touching the hint timer or suspended state. */
  public clearTimer(): void {
    if (!this.timer) return;
    this.clock.clearTimeout(this.timer);
    this.timer = null;
  }

  /** Stops polling dead: cancels both timers and makes `scheduleNext` a no-op. */
  public suspend(): void {
    this.isSuspended = true;
    this.clearTimers();
  }

  /** Clears the suspended state. The caller polls or schedules the next round. */
  public resume(): void {
    this.isSuspended = false;
  }

  private clearTimers(): void {
    this.clearTimer();
    if (!this.hintTimer) return;
    this.clock.clearTimeout(this.hintTimer);
    this.hintTimer = null;
  }

  /**
   * Records the power source and, by default, re-arms at the new interval.
   *
   * The initial reading passes `false` because no poll has been scheduled yet.
   */
  public setOnBattery(onBattery: boolean, reschedule = true): void {
    this.isOnBattery = onBattery;
    if (reschedule) this.scheduleNext();
  }

  /**
   * Switches between the background and fast intervals.
   *
   * When the interval shortens the poll runs now rather than waiting out a timer armed
   * at the old interval; when it lengthens the pending timer is replaced.
   */
  public setFastMode(enabled: boolean): void {
    if (this.isFast === enabled) return;
    const previous = this.effectiveIntervalMs();
    this.isFast = enabled;
    if (this.isSuspended) return;
    if (this.effectiveIntervalMs() < previous) {
      this.clearTimer();
      this.poll();
    } else {
      this.scheduleNext();
    }
  }

  public setIntervals(acIntervalMs: number, batteryIntervalMs: number): void {
    this.acIntervalMs = acIntervalMs;
    this.batteryIntervalMs = batteryIntervalMs;
    this.scheduleNext();
  }

  public setBaseInterval(acIntervalMs: number): void {
    this.acIntervalMs = acIntervalMs;
    this.scheduleNext();
  }

  /** Claims the in-flight slot; false when a poll is already running. */
  public beginPoll(): boolean {
    if (this.isPolling) return false;
    this.isPolling = true;
    return true;
  }

  /**
   * Releases the in-flight slot and records whether the round read anything.
   *
   * A failed round advances the backoff and a successful one resets it. The caller
   * decides what counts as failure; a cadence without a backoff cap ignores it. A
   * call with no poll in flight does nothing, so an app may release early and again
   * in its `finally`.
   */
  public endPoll(succeeded = true): void {
    if (!this.isPolling) return;
    this.isPolling = false;
    if (this.backoffCapMs === undefined) return;
    this.consecutiveFailures = succeeded ? 0 : this.consecutiveFailures + 1;
  }

  /**
   * Polls shortly, because the user's action changed the account.
   *
   * A hint is a trigger only; the poll response stays the sole source of truth. Hints
   * are rate-limited but never dropped: one arriving inside the cooldown is deferred to
   * the end of it, so a burst costs one fetch and a hint after the first still gets
   * served.
   */
  public requestHint(): void {
    if (this.isSuspended) return;
    // A queued hint already covers this one; letting it stand serves a steady trickle.
    if (this.hintTimer) return;

    const sinceLastPoll =
      this.lastHintPollAt === null ? Infinity : this.clock.now() - this.lastHintPollAt;
    const delay =
      sinceLastPoll >= POLL_HINT_COOLDOWN_MS
        ? POLL_HINT_DELAY_MS
        : Math.max(POLL_HINT_DELAY_MS, POLL_HINT_COOLDOWN_MS - sinceLastPoll);

    this.hintTimer = this.clock.setTimeout(() => this.fireHint(), delay);
  }

  private fireHint(): void {
    this.hintTimer = null;
    if (this.isPolling) {
      // A running poll would drop this call outright, so wait out the delay and try
      // again rather than losing the hint.
      this.hintTimer = this.clock.setTimeout(() => this.fireHint(), POLL_HINT_DELAY_MS);
      return;
    }
    this.lastHintPollAt = this.clock.now();
    this.poll();
  }
}
