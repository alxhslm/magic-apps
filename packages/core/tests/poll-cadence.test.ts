import { describe, it, expect, vi } from 'vitest';
import {
  PollCadence,
  POLL_HINT_COOLDOWN_MS,
  POLL_HINT_DELAY_MS,
  type PollClock,
  type PollTimerHandle,
} from '../src/poll-cadence.js';

/** A clock the test drives by hand, so cadence timing needs no fake globals. */
class FakeClock implements PollClock {
  private time = 0;
  private nextId = 1;
  private timers = new Map<number, { at: number; fn: () => void }>();

  public now = (): number => this.time;

  public setTimeout = (fn: () => void, ms: number): PollTimerHandle => {
    const id = this.nextId++;
    this.timers.set(id, { at: this.time + ms, fn });
    return id as unknown as PollTimerHandle;
  };

  public clearTimeout = (handle: PollTimerHandle): void => {
    this.timers.delete(handle as unknown as number);
  };

  public get pending(): number {
    return this.timers.size;
  }

  public advance(ms: number): void {
    const target = this.time + ms;
    for (;;) {
      let earliest: [number, { at: number; fn: () => void }] | null = null;
      for (const entry of this.timers) {
        if (entry[1].at > target) continue;
        if (!earliest || entry[1].at < earliest[1].at) earliest = entry;
      }
      if (!earliest) break;
      this.timers.delete(earliest[0]);
      this.time = earliest[1].at;
      earliest[1].fn();
    }
    this.time = target;
  }
}

function makeCadence(
  overrides: Partial<ConstructorParameters<typeof PollCadence>[0]> = {},
  clock = new FakeClock(),
): { cadence: PollCadence; clock: FakeClock; poll: ReturnType<typeof vi.fn> } {
  const poll = vi.fn();
  const cadence = new PollCadence({
    acIntervalMs: 60_000,
    batteryIntervalMs: 180_000,
    poll,
    clock,
    ...overrides,
  });
  return { cadence, clock, poll };
}

describe('PollCadence', () => {
  it('runs the poll after the mains interval', () => {
    const { cadence, clock, poll } = makeCadence();

    cadence.scheduleNext();
    clock.advance(59_999);
    expect(poll).not.toHaveBeenCalled();
    clock.advance(1);
    expect(poll).toHaveBeenCalledTimes(1);
  });

  it('replaces a pending timer rather than running two polls', () => {
    const { cadence, clock, poll } = makeCadence();

    cadence.scheduleNext();
    clock.advance(30_000);
    cadence.scheduleNext();
    clock.advance(30_000);
    expect(poll).not.toHaveBeenCalled();
    clock.advance(30_000);
    expect(poll).toHaveBeenCalledTimes(1);
  });

  it('switches to the battery interval and back', () => {
    const { cadence, clock, poll } = makeCadence();

    cadence.setOnBattery(true);
    expect(cadence.effectiveIntervalMs()).toBe(180_000);
    clock.advance(60_000);
    expect(poll).not.toHaveBeenCalled();
    clock.advance(120_000);
    expect(poll).toHaveBeenCalledTimes(1);

    cadence.setOnBattery(false);
    expect(cadence.effectiveIntervalMs()).toBe(60_000);
  });

  it('doubles the interval per failed round and caps it', () => {
    const { cadence } = makeCadence({ backoffCapMs: 300_000 });

    cadence.beginPoll();
    cadence.endPoll(false);
    expect(cadence.effectiveIntervalMs()).toBe(120_000);

    cadence.beginPoll();
    cadence.endPoll(false);
    expect(cadence.effectiveIntervalMs()).toBe(240_000);

    cadence.beginPoll();
    cadence.endPoll(false);
    expect(cadence.effectiveIntervalMs()).toBe(300_000);
  });

  it('resets the backoff when a round reads something', () => {
    const { cadence } = makeCadence({ backoffCapMs: 300_000 });

    cadence.beginPoll();
    cadence.endPoll(false);
    cadence.beginPoll();
    cadence.endPoll(false);
    expect(cadence.effectiveIntervalMs()).toBe(240_000);

    cadence.beginPoll();
    cadence.endPoll(true);
    expect(cadence.effectiveIntervalMs()).toBe(60_000);
  });

  it('keeps the base interval when no backoff cap is configured', () => {
    const { cadence } = makeCadence();

    cadence.beginPoll();
    cadence.endPoll(false);
    expect(cadence.effectiveIntervalMs()).toBe(60_000);
  });

  it('stops doubling after eight failed rounds', () => {
    const { cadence } = makeCadence({ acIntervalMs: 1000, backoffCapMs: 10_000_000 });

    for (let round = 0; round < 12; round++) {
      cadence.beginPoll();
      cadence.endPoll(false);
    }
    expect(cadence.effectiveIntervalMs()).toBe(1000 * 2 ** 8);
  });

  it('ignores an end without a poll in flight', () => {
    const { cadence } = makeCadence({ backoffCapMs: 300_000 });

    cadence.beginPoll();
    cadence.endPoll(false);
    expect(cadence.effectiveIntervalMs()).toBe(120_000);

    // Releasing early and again in a `finally` must not count the failure twice.
    cadence.endPoll(false);
    expect(cadence.effectiveIntervalMs()).toBe(120_000);

    cadence.endPoll(true);
    expect(cadence.effectiveIntervalMs()).toBe(120_000);
  });

  it('stops polling while suspended and arms again after resume', () => {
    const { cadence, clock, poll } = makeCadence();

    cadence.scheduleNext();
    cadence.suspend();
    expect(cadence.suspended).toBe(true);
    expect(clock.pending).toBe(0);

    clock.advance(600_000);
    expect(poll).not.toHaveBeenCalled();
    cadence.scheduleNext();
    expect(clock.pending).toBe(0);

    cadence.resume();
    cadence.scheduleNext();
    clock.advance(60_000);
    expect(poll).toHaveBeenCalledTimes(1);
  });

  it('refuses a second poll while one is in flight', () => {
    const { cadence } = makeCadence();

    expect(cadence.beginPoll()).toBe(true);
    expect(cadence.polling).toBe(true);
    expect(cadence.beginPoll()).toBe(false);

    cadence.endPoll();
    expect(cadence.polling).toBe(false);
    expect(cadence.beginPoll()).toBe(true);
  });

  it('polls a hint delay after the hint rather than at the next tick', () => {
    const { cadence, clock, poll } = makeCadence();

    cadence.requestHint();
    clock.advance(POLL_HINT_DELAY_MS - 1);
    expect(poll).not.toHaveBeenCalled();
    clock.advance(1);
    expect(poll).toHaveBeenCalledTimes(1);
  });

  it('collapses a burst of hints into one poll', () => {
    const { cadence, clock, poll } = makeCadence();

    cadence.requestHint();
    cadence.requestHint();
    cadence.requestHint();
    clock.advance(POLL_HINT_DELAY_MS);
    expect(poll).toHaveBeenCalledTimes(1);
  });

  it('defers a hint inside the cooldown instead of dropping it', () => {
    const { cadence, clock, poll } = makeCadence();

    cadence.requestHint();
    clock.advance(POLL_HINT_DELAY_MS);
    expect(poll).toHaveBeenCalledTimes(1);

    cadence.requestHint();
    clock.advance(POLL_HINT_COOLDOWN_MS - 1);
    expect(poll).toHaveBeenCalledTimes(1);
    clock.advance(1);
    expect(poll).toHaveBeenCalledTimes(2);
  });

  it('waits for an in-flight poll before serving a hint', () => {
    const { cadence, clock, poll } = makeCadence();

    cadence.beginPoll();
    cadence.requestHint();
    clock.advance(POLL_HINT_DELAY_MS);
    expect(poll).not.toHaveBeenCalled();

    cadence.endPoll();
    clock.advance(POLL_HINT_DELAY_MS);
    expect(poll).toHaveBeenCalledTimes(1);
  });

  it('ignores hints while suspended', () => {
    const { cadence, clock, poll } = makeCadence();

    cadence.suspend();
    cadence.requestHint();
    clock.advance(POLL_HINT_DELAY_MS * 10);
    expect(poll).not.toHaveBeenCalled();
  });

  it('cancels a queued hint on suspend', () => {
    const { cadence, clock, poll } = makeCadence();

    cadence.requestHint();
    cadence.suspend();
    cadence.resume();
    clock.advance(POLL_HINT_DELAY_MS * 10);
    expect(poll).not.toHaveBeenCalled();
  });

  it('polls immediately when fast mode shortens the interval', () => {
    const { cadence, clock, poll } = makeCadence({
      fastAcIntervalMs: 5_000,
      fastBatteryIntervalMs: 8_000,
    });

    cadence.scheduleNext();
    cadence.setFastMode(true);
    expect(poll).toHaveBeenCalledTimes(1);
    expect(cadence.effectiveIntervalMs()).toBe(5_000);

    cadence.setOnBattery(true);
    expect(cadence.effectiveIntervalMs()).toBe(8_000);

    cadence.setFastMode(false);
    expect(cadence.effectiveIntervalMs()).toBe(180_000);
    clock.advance(180_000);
    expect(poll).toHaveBeenCalledTimes(2);
  });

  it('adopts new intervals and re-arms at them', () => {
    const { cadence, clock, poll } = makeCadence();

    cadence.scheduleNext();
    cadence.setIntervals(30_000, 120_000);
    clock.advance(30_000);
    expect(poll).toHaveBeenCalledTimes(1);

    cadence.setBaseInterval(10_000);
    clock.advance(10_000);
    expect(poll).toHaveBeenCalledTimes(2);
  });
});
