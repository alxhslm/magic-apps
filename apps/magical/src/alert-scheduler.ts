import { createLogger } from '@magic-apps/core/logger';
import { RESPONSE_DECLINED, type NormalizedCalendarEvent } from './calendar-decoder.js';

const log = createLogger('AlertScheduler');

/**
 * alert-scheduler.ts
 *
 * Decides when a meeting alert fires, and arms a timer for that exact moment.
 *
 * Deliberately knows nothing about where events came from or how banners are drawn. It
 * takes normalised events and calls back; `calendar-poller.ts` and the EventKit bridge
 * feed it, `notification-manager.ts` consumes it. See
 * `docs/magical/notifications.md#alert-scheduler`.
 *
 * Three properties this module exists to guarantee:
 *
 * 1. **Alerts land on the second.** A poll tick is the wrong granularity — "five minutes
 *    before" must not mean "some time in the five minutes before".
 * 2. **An alert fires once.** Not once per poll, not again after a restart, and not
 *    again when the same event arrives from a second source.
 * 3. **An alert it has seen is never lost to a slow poll.** The next poll can be an hour
 *    away, so far alerts are held rather than left to it.
 * 4. **A banner stops being current when its meeting does.** A delivered banner is held
 *    until its event ends, or the poll reports the event gone, declined or moved, and is
 *    then handed back to be taken off the screen.
 */

/**
 * Longest a single timer may run.
 *
 * A longer timer drifts when the machine sleeps or the clock changes, so the callback
 * checks the clock and waits again. Alerts further out are held in `waiting`.
 */
const MAX_TIMER_MS = 10 * 60 * 1000;

/**
 * Tolerance for firing late.
 *
 * A machine asleep through an alert wakes with the moment already past. Firing a banner
 * for a meeting that started forty minutes ago is noise, but one that started ninety
 * seconds ago is still worth having — the user is late, and telling them is the whole
 * point.
 */
const LATE_TOLERANCE_MS = 2 * 60 * 1000;

/**
 * How many delivered banners are remembered.
 *
 * A record only has to outlive its banner, so in use the set holds the meetings whose
 * banners are still on screen: a handful at most. The cap is what stops a clock wound
 * backwards, or a long run of banners whose meetings never end, from growing the persisted
 * list for ever.
 */
const MAX_DELIVERED_ALERTS = 64;

export interface ScheduledAlert {
  /** Stable across restarts and across sources; see `alertKey`. */
  key: string;
  event: NormalizedCalendarEvent;
  sourceId: string;
  /** When the banner should appear. */
  fireAt: Date;
  /** Minutes before the event start this alert represents. */
  leadMinutes: number;
  /**
   * The fireAt is a Snooze override, not the moment the poll computed.
   *
   * A snoozed alert keeps its key in `notified` so `schedule()` never re-arms the
   * already-passed original moment, and this flag lets the fire path ring the one
   * re-fire anyway.
   */
  snoozed?: boolean;
}

/**
 * A banner that has been delivered and may still be on screen.
 *
 * Held so the banner can be taken back the moment it stops being current. It names the
 * meeting rather than carrying its `ScheduledAlert`, because the alert key includes both
 * the lead time and the start time: after a settings change or a reschedule the meeting
 * arrives under a key that matches no delivered banner.
 */
export interface DeliveredAlert {
  /** The notification id the banner was posted with. */
  key: string;
  sourceId: string;
  eventId: string;
  /** Epoch milliseconds the meeting started when the banner was posted. */
  startTime: number;
  /** Epoch milliseconds the meeting ends, which is when the banner stops being current. */
  endTime: number;
}

export interface AlertSchedulerOptions {
  /** Minutes before the start to alert. */
  leadMinutes: number;
  onFire: (alert: ScheduledAlert) => boolean | void;
  /** Keys already notified in an earlier run, so a restart does not replay them. */
  alreadyNotified?: Iterable<string>;
  /** Called when a key is consumed, so the caller can persist it. */
  onNotified?: (key: string) => void;
  /** Banners delivered in an earlier run, so they can still be taken back. */
  alreadyDelivered?: Iterable<DeliveredAlert>;
  /** Called when a delivered banner is no longer current, by its notification id. */
  onWithdraw?: (key: string) => void;
  /** Called whenever the delivered set changes, so the caller can persist it. */
  onDelivered?: (delivered: readonly DeliveredAlert[]) => void;
  now?: () => number;
}

/**
 * When a delivered banner stops being current: the end of its meeting.
 *
 * A zero-length entry ends where it starts, and a malformed one can carry an end before its
 * start. Neither may withdraw a banner before the meeting has begun, so the start is the
 * earliest end that counts.
 */
function meetingEndOf(event: NormalizedCalendarEvent): number {
  return Math.max(event.endTime.getTime(), event.startTime.getTime());
}

/**
 * Names one occurrence, without the lead time `alertKey` carries.
 *
 * The start time is part of it: a meeting moved to another slot is a different banner, and
 * the one already delivered has to be recognised as stale rather than matched to the move.
 */
function occurrenceOf(eventId: string, startTime: number): string {
  return `${eventId}@${startTime}`;
}

/**
 * Identifies one alert, for one occurrence, once.
 *
 * Built from the recurrence instance where there is one, which is the case for an
 * occurrence this app expanded itself. An occurrence the wire returned needs no such
 * help: it arrives with its own id, `<seriesId>_<occurrenceStartUTC>Z`. The start time
 * is included so a rescheduled meeting is a new alert rather than a suppressed one, and
 * the lead time so changing the setting does not resurrect old alerts.
 *
 * What must never go in here is the series anchor at `IDX.seriesAnchor`. Every
 * occurrence of a series carries the same one, so keying on it alerts for whichever
 * occurrence is seen first and stays silent for the rest of the year.
 */
export function alertKey(
  event: NormalizedCalendarEvent,
  leadMinutes: number,
  sourceId: string,
): string {
  const occurrence = event.instanceId ?? `${event.id}@${event.startTime.getTime()}`;
  return `${sourceId}|${occurrence}|${leadMinutes}`;
}

/**
 * Decides whether an event is eligible for a meeting alert.
 *
 * All-day entries are excluded: a birthday or an out-of-office block has no moment to be
 * five minutes early for.
 *
 * Declined meetings are excluded too. The code is `1`, measured by declining a live
 * invitation; tentative has still never been observed, so an unrecognised code alerts
 * rather than being guessed at. Dropping an alert for a meeting the user accepted is a
 * missed meeting, which is far worse than one extra banner.
 *
 * Calendars muted by the user in Settings are also excluded, and only when every calendar
 * the event is on is muted. An event held by a muted calendar and an unmuted one is still
 * on the unmuted one, and muting a calendar of someone else's meetings is not a request to
 * lose the alert for a meeting the user is in.
 */
export function isAlertable(
  event: NormalizedCalendarEvent,
  disabledCalendarIds?: ReadonlySet<string> | readonly string[],
): boolean {
  if (event.isAllDay) return false;
  if (event.myResponseStatus === RESPONSE_DECLINED) return false;
  if (disabledCalendarIds && event.calendarIds.length > 0) {
    const disabled =
      disabledCalendarIds instanceof Set ? disabledCalendarIds : new Set(disabledCalendarIds);
    if (event.calendarIds.every((id) => disabled.has(id))) return false;
  }
  return !Number.isNaN(event.startTime.getTime());
}

/**
 * Schedules alerts for a set of events and fires them at their exact moment.
 *
 * `schedule` is idempotent: call it after every poll with the full upcoming window, and
 * it re-arms what changed and leaves the rest alone.
 */
export class AlertScheduler {
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private armed = new Map<string, ScheduledAlert>();
  /**
   * Alerts that have fired and whose banner may still be on screen.
   *
   * Snooze arrives *after* the alert fires — that is the whole point of the button — so
   * the alert has to outlive its own dispatch or the action has nothing to re-arm.
   */
  private recentlyFired = new Map<string, ScheduledAlert>();
  /**
   * Alerts further out than one timer can reach, per source.
   *
   * The next poll can be an hour away, so it cannot be trusted to arm these. There is one
   * timer per source, for the earliest alert in the set. When that alert fires, the next
   * one gets the timer. A year of events costs one timer per source, not one per event.
   */
  private waiting = new Map<string, Map<string, ScheduledAlert>>();
  /** Delivered banners still on screen, and so still able to be taken back. */
  private delivered = new Map<string, DeliveredAlert>();
  /** One expiry timer per delivered banner, capped the way an alert's timer is. */
  private withdrawTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private notified: Set<string>;
  private leadMinutes: number;
  private readonly onFire: (alert: ScheduledAlert) => boolean | void;
  private readonly onNotified?: (key: string) => void;
  private readonly onWithdraw?: (key: string) => void;
  private readonly onDelivered?: (delivered: readonly DeliveredAlert[]) => void;
  private readonly now: () => number;

  constructor(options: AlertSchedulerOptions) {
    this.leadMinutes = options.leadMinutes;
    this.onFire = options.onFire;
    this.onNotified = options.onNotified;
    this.onWithdraw = options.onWithdraw;
    this.onDelivered = options.onDelivered;
    this.notified = new Set(options.alreadyNotified ?? []);
    for (const delivered of options.alreadyDelivered ?? []) {
      this.delivered.set(delivered.key, delivered);
    }
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * Banners delivered and not yet taken back, for the caller to persist.
   *
   * Banners delivered in an earlier run are here from construction, so a relaunch can
   * withdraw one whose meeting ended while the app was closed.
   */
  public deliveredAlerts(): DeliveredAlert[] {
    return [...this.delivered.values()];
  }

  /**
   * Takes back the banner for one alert because the user acted on it.
   *
   * Join, Snooze and Open all answer what the banner was asking, and a banner left up for a
   * second press is one the user has already dealt with. Snooze posts a fresh banner under
   * the same key at its own moment, which replaces the record this drops.
   */
  public withdrawDelivered(key: string): boolean {
    if (!this.delivered.has(key)) return false;
    this.dropDelivered(key, 'the user acted on it');
    return true;
  }

  /** Alerts currently armed, for inspection and tests. */
  public pending(): ScheduledAlert[] {
    return [...this.armed.values()].sort((a, b) => a.fireAt.getTime() - b.fireAt.getTime());
  }

  /**
   * How long before an event to alert.
   *
   * The event's own notification time where it has one, because a user who set a
   * meeting to warn them 8 minutes ahead meant that meeting, not all of them. Google
   * fires every notification an event carries; this app shows one banner, so it takes
   * the earliest and gives the most warning asked for.
   *
   * Everything else falls back to the global setting. That covers both an event taking
   * its calendar's default and one whose notifications have been removed — the payload
   * this reads does not distinguish them, and does not carry the calendar's default
   * either.
   */
  private leadFor(event: NormalizedCalendarEvent): number {
    const own = event.reminders;
    if (!Array.isArray(own) || own.length === 0) return this.leadMinutes;
    return Math.max(...own);
  }

  public setLeadMinutes(leadMinutes: number): void {
    if (leadMinutes === this.leadMinutes) return;
    log.info(
      `Lead time ${this.leadMinutes} -> ${leadMinutes} min; dropping ${this.armed.size} armed alert(s)`,
    );
    this.leadMinutes = leadMinutes;
    // Every armed alert is now at the wrong moment and carries a key derived from the
    // old lead, so both the timers and the record of them go. The next schedule() re-arms
    // from scratch; leaving `armed` populated would let reconcile() resurrect the old
    // moments after a wake.
    this.clearTimers();
    this.armed.clear();
    // Cleared for the same reason: their keys carry the old lead.
    this.waiting.clear();
  }

  /**
   * Re-arms timers for `events`.
   *
   * Events that have disappeared from the window — cancelled, or moved out of range —
   * have their timers dropped, so a deleted meeting does not still ring.
   */
  public schedule(sourceId: string, events: NormalizedCalendarEvent[]): void {
    const keep = new Set<string>();
    const armedBefore = new Set(this.armed.keys());
    let alertable = 0;
    let soonest: { id: string; fireAt: Date; delayMs: number } | null = null;

    // Rebuilt from this poll, so the one timer always belongs to the earliest alert.
    this.clearWaiting(sourceId);
    const waiting = new Map<string, ScheduledAlert>();

    for (const event of events) {
      if (!isAlertable(event)) continue;
      alertable++;

      const leadMinutes = this.leadFor(event);
      const key = alertKey(event, leadMinutes, sourceId);
      keep.add(key);
      if (this.notified.has(key)) continue;

      const fireAt = new Date(event.startTime.getTime() - leadMinutes * 60_000);
      const delay = fireAt.getTime() - this.now();

      // Tracked before the horizon checks, so the log can say what the nearest candidate
      // was even on a poll that armed nothing. Otherwise "armed 0" is indistinguishable
      // from "saw nothing", which is the state that makes a missing banner unexplainable.
      if (delay >= -LATE_TOLERANCE_MS && (!soonest || delay < soonest.delayMs)) {
        soonest = { id: event.id, fireAt, delayMs: delay };
      }

      if (delay < -LATE_TOLERANCE_MS) continue;

      const alert: ScheduledAlert = { key, event, sourceId, fireAt, leadMinutes };
      if (delay > MAX_TIMER_MS) {
        waiting.set(key, alert);
        continue;
      }
      this.arm(alert, Math.max(0, delay));
    }

    // Drop anything armed for this source that is no longer in the window.
    for (const [key, alert] of this.armed) {
      if (alert.sourceId === sourceId && !keep.has(key)) this.cancel(key);
    }

    this.waiting.set(sourceId, waiting);
    this.armNextWaiting(sourceId);
    // After arming, so a banner whose event moved is taken back by the same poll that found
    // the move, and the replacement alert is already armed for the new moment.
    this.reconcileDelivered(sourceId, events);

    this.logScheduleOutcome(sourceId, events.length, alertable, armedBefore, soonest, waiting.size);
  }

  /**
   * Reports what one poll made of its events.
   *
   * One line per source per poll, which is the only way a missing banner can be
   * explained afterwards: it distinguishes "no events", "none alertable", "the nearest
   * one is still beyond the timer horizon" and "armed, and here is when it fires".
   *
   * Event titles stay out of it. A meeting title is calendar content and the log is
   * written to be attached to a bug report; the event id follows the occurrence as far
   * as the banner without carrying any of it.
   */
  private logScheduleOutcome(
    sourceId: string,
    eventCount: number,
    alertable: number,
    before: Set<string>,
    soonest: { id: string; fireAt: Date; delayMs: number } | null,
    waiting: number,
  ): void {
    const added = [...this.armed.keys()].filter((key) => !before.has(key)).length;
    const dropped = [...before].filter((key) => !this.armed.has(key)).length;

    const nextPart = soonest
      ? `; soonest ${soonest.id} fires ${soonest.fireAt.toISOString()} in ${Math.round(soonest.delayMs / 1000)}s`
      : '; nothing upcoming';
    log.info(
      `${sourceId}: ${eventCount} event(s), ${alertable} alertable, armed ${added}, dropped ${dropped}, ${this.armed.size} pending, ${waiting} waiting (lead ${this.leadMinutes} min)${nextPart}`,
    );
  }

  /**
   * Re-evaluates every armed timer against the wall clock.
   *
   * `setTimeout` measures elapsed time, not wall-clock time, so a machine that sleeps
   * for an hour wakes with its timers an hour behind. Call this on `powerMonitor`
   * resume and on a system clock change; anything whose moment has passed fires
   * immediately, within the late tolerance.
   */
  public reconcile(): void {
    const alerts = [...this.armed.values()];
    this.clearTimers();

    for (const alert of alerts) {
      // A snoozed alert's key is in `notified` by design, so it must not be treated as
      // a done replay here; it falls through to be re-armed at its snoozed moment.
      if (this.notified.has(alert.key) && !alert.snoozed) {
        this.armed.delete(alert.key);
        this.waiting.get(alert.sourceId)?.delete(alert.key);
        continue;
      }
      const delay = alert.fireAt.getTime() - this.now();
      if (delay < -LATE_TOLERANCE_MS) {
        // Clearing the timer is not enough: left in `armed`, the alert would count as
        // pending for ever, because schedule() keeps every key still in the window.
        this.armed.delete(alert.key);
        this.waiting.get(alert.sourceId)?.delete(alert.key);
        this.logDrop(alert, -delay);
        continue;
      }
      this.armCapped(alert, delay);
    }

    // A dropped alert may have been the one carrying its source's horizon.
    for (const sourceId of [...this.waiting.keys()]) this.armNextWaiting(sourceId);

    // A delivered banner's expiry is judged against the same clock. A machine that slept
    // through the end of a meeting wakes with its timer behind, and one whose clock moved
    // backwards holds a banner the timer would take back too soon.
    for (const delivered of this.delivered.values()) this.recheckWithdraw(delivered);
  }

  /**
   * Re-arms one alert a fixed number of minutes out, without marking it notified.
   *
   * Accepts a key that has already fired, which is the normal case: the user is pressing
   * Snooze on a visible banner.
   */
  public snooze(key: string, minutes: number): boolean {
    const alert = this.armed.get(key) ?? this.recentlyFired.get(key) ?? null;
    if (!alert) return false;

    // Re-queue at the snoozed moment. The key stays in `notified`, so schedule() never
    // re-arms the passed original moment; `snoozed` lets the timer armed here ring.
    const fireAt = new Date(this.now() + minutes * 60_000);
    this.arm({ ...alert, fireAt, snoozed: true }, minutes * 60_000);
    return true;
  }

  public cancel(key: string): void {
    const timer = this.timers.get(key);
    if (timer) clearTimeout(timer);
    this.timers.delete(key);
    this.armed.delete(key);
  }

  /**
   * Cancels everything belonging to a source, for when its account is removed.
   *
   * `schedule()` only prunes within the source it is given, so an account that stops
   * being polled leaves its timers armed and its meetings still ring; the banner then
   * names an account the user has signed out of, and clicking it goes nowhere.
   *
   * `notified` keeps its keys. Dropping them would let a meeting that has already rung
   * ring a second time if the same account were added back inside the lead window, and
   * re-ringing is worse than staying quiet.
   */
  public forget(sourceId: string): void {
    for (const [key, alert] of this.armed) {
      if (alert.sourceId === sourceId) this.cancel(key);
    }
    this.waiting.delete(sourceId);
    for (const [key, alert] of this.recentlyFired) {
      if (alert.sourceId === sourceId) this.recentlyFired.delete(key);
    }
    // A banner on screen for an account that is gone names someone the user can no longer
    // act as, and a press on it goes nowhere; it goes the same way as the armed timers.
    for (const delivered of [...this.delivered.values()]) {
      if (delivered.sourceId === sourceId) {
        this.dropDelivered(delivered.key, 'its source no longer alerts');
      }
    }
    // The already-fired suppression list is keyed `<sourceId>|…`, so an account that has
    // gone leaves entries nothing will ever match again.
    for (const key of [...this.notified]) {
      if (key.startsWith(`${sourceId}|`)) this.notified.delete(key);
    }
  }

  public dispose(): void {
    this.clearTimers();
    for (const key of [...this.withdrawTimers.keys()]) this.clearWithdrawTimer(key);
    this.armed.clear();
    this.waiting.clear();
    this.recentlyFired.clear();
    // The records are the caller's to persist; only this run's timers and memory go.
    this.delivered.clear();
  }

  /**
   * Re-checks one source's delivered banners against the events it now reports.
   *
   * A banner is taken back when its meeting is no longer one to alert for: deleted,
   * declined, muted, or moved to another start. Matching is by occurrence rather than by
   * alert key, so a moved meeting is recognised as the one the banner was about even though
   * it now arrives under a key of its own.
   */
  private reconcileDelivered(sourceId: string, events: NormalizedCalendarEvent[]): void {
    const current = new Map<string, NormalizedCalendarEvent>();
    for (const event of events) {
      if (isAlertable(event)) {
        current.set(occurrenceOf(event.id, event.startTime.getTime()), event);
      }
    }

    let changed = false;
    for (const delivered of [...this.delivered.values()]) {
      if (delivered.sourceId !== sourceId) continue;
      const event = current.get(occurrenceOf(delivered.eventId, delivered.startTime));
      if (!event) {
        this.dropDelivered(delivered.key, 'the event is gone, declined or moved');
        continue;
      }
      // Still the same meeting at the same moment, so the banner stays. A meeting extended
      // or shortened after its banner was posted is the one thing the poll can change about
      // it, and the expiry follows the calendar rather than the poll that posted it.
      const endTime = meetingEndOf(event);
      if (endTime !== delivered.endTime) {
        delivered.endTime = endTime;
        changed = true;
      }
      this.recheckWithdraw(delivered);
    }
    if (changed) this.reportDelivered();
  }

  /** Records a banner as delivered and arms its withdrawal for the end of the meeting. */
  private rememberDelivered(alert: ScheduledAlert): void {
    const delivered: DeliveredAlert = {
      key: alert.key,
      sourceId: alert.sourceId,
      eventId: alert.event.id,
      startTime: alert.event.startTime.getTime(),
      endTime: meetingEndOf(alert.event),
    };
    this.delivered.set(delivered.key, delivered);
    this.trimDelivered();
    this.recheckWithdraw(delivered);
    this.reportDelivered();
  }

  /**
   * Keeps the persisted set bounded; see `MAX_DELIVERED_ALERTS`.
   *
   * The record nearest its end goes, since it is the one with least left to withdraw. Its
   * banner is left alone rather than taken back: evicting is only possible when far more
   * banners are live than macOS ever shows, and a stale banner is a smaller failure than
   * one removed while the user is reading it.
   */
  private trimDelivered(): void {
    while (this.delivered.size > MAX_DELIVERED_ALERTS) {
      let nearest: DeliveredAlert | null = null;
      for (const delivered of this.delivered.values()) {
        if (!nearest || delivered.endTime < nearest.endTime) nearest = delivered;
      }
      if (!nearest) return;
      this.clearWithdrawTimer(nearest.key);
      this.delivered.delete(nearest.key);
    }
  }

  /**
   * Arms one banner's withdrawal at the end of its meeting, or takes it back now if that
   * moment has already passed.
   */
  private recheckWithdraw(delivered: DeliveredAlert): void {
    const remaining = delivered.endTime - this.now();
    if (Number.isNaN(remaining) || remaining <= 0) {
      this.dropDelivered(delivered.key, 'the meeting has ended');
      return;
    }
    this.clearWithdrawTimer(delivered.key);
    this.withdrawTimers.set(
      delivered.key,
      setTimeout(() => this.recheckWithdrawTimer(delivered.key), Math.min(remaining, MAX_TIMER_MS)),
    );
  }

  /**
   * The expiry timer for one banner.
   *
   * Makes the same judgement the fire path does: a timer that slept through the end of a
   * meeting runs behind the wall clock, so the clock decides rather than the timer's delay.
   */
  private recheckWithdrawTimer(key: string): void {
    this.withdrawTimers.delete(key);
    const delivered = this.delivered.get(key);
    if (delivered) this.recheckWithdraw(delivered);
  }

  private clearWithdrawTimer(key: string): void {
    const timer = this.withdrawTimers.get(key);
    if (timer) clearTimeout(timer);
    this.withdrawTimers.delete(key);
  }

  /**
   * Takes back one banner and forgets it.
   *
   * The banner goes first: a caller that throws while recording the change leaves a record
   * that will try again, rather than a banner nothing knows about.
   */
  private dropDelivered(key: string, reason: string): void {
    const delivered = this.delivered.get(key);
    if (!delivered) return;
    this.clearWithdrawTimer(key);
    log.info(`Withdrawing banner for ${delivered.eventId} from ${delivered.sourceId}: ${reason}`);
    this.onWithdraw?.(key);
    this.delivered.delete(key);
    this.reportDelivered();
  }

  private reportDelivered(): void {
    this.onDelivered?.(this.deliveredAlerts());
  }

  /** Drops a source's waiting timers, so `schedule()` can rebuild them. */
  private clearWaiting(sourceId: string): void {
    const waiting = this.waiting.get(sourceId);
    if (!waiting) return;
    for (const key of waiting.keys()) this.cancel(key);
    this.waiting.delete(sourceId);
  }

  /**
   * Arms the earliest alert that is still beyond the timer horizon.
   *
   * There is one timer per source, however many alerts are waiting. The rest stay in
   * `waiting` until this one fires. An alert that went stale while waiting is dropped
   * here.
   */
  private armNextWaiting(sourceId: string): void {
    const waiting = this.waiting.get(sourceId);
    if (!waiting) return;

    for (;;) {
      let next: ScheduledAlert | null = null;
      for (const alert of waiting.values()) {
        if (this.notified.has(alert.key)) continue;
        if (!next || alert.fireAt.getTime() < next.fireAt.getTime()) next = alert;
      }
      if (!next) return;

      const delay = next.fireAt.getTime() - this.now();
      if (delay >= -LATE_TOLERANCE_MS) {
        this.armCapped(next, delay);
        return;
      }
      waiting.delete(next.key);
      this.logDrop(next, -delay);
    }
  }

  /** Arms for `delay`, capped at one horizon. */
  private armCapped(alert: ScheduledAlert, delay: number): void {
    this.arm(alert, Math.min(Math.max(0, delay), MAX_TIMER_MS));
  }

  private arm(alert: ScheduledAlert, delay: number): void {
    this.cancel(alert.key);
    this.armed.set(alert.key, alert);
    this.timers.set(
      alert.key,
      setTimeout(() => this.fire(alert), delay),
    );
  }

  private fire(alert: ScheduledAlert): void {
    this.timers.delete(alert.key);
    this.armed.delete(alert.key);
    // A snoozed alert overrides the `notified` guard: its key is notified, but its
    // whole point is that this timer still rings.
    if (this.notified.has(alert.key) && !alert.snoozed) {
      this.consume(alert);
      return;
    }

    // A timer left behind by sleep can fire before `powerMonitor`'s resume handler has
    // run, so the callback has to judge itself against the wall clock rather than trust
    // that `reconcile()` already did. Without this, closing the lid through an alert and
    // opening it an hour later posts the banner as if nothing had happened.
    const remaining = alert.fireAt.getTime() - this.now();
    if (remaining > 0) {
      // The clock moved backwards under a timer that had already elapsed, or this was the
      // horizon re-check arriving early. Wait for the moment again instead of firing early.
      this.armCapped(alert, remaining);
      return;
    }
    if (-remaining > LATE_TOLERANCE_MS) {
      this.consume(alert);
      this.logDrop(alert, -remaining);
      return;
    }

    // A snoozed alert can come due after its meeting has finished. Posting a banner only to
    // take it back in the same instant is a flash of the false alarm the late tolerance
    // exists to prevent, so the alert is dropped rather than rung.
    if (meetingEndOf(alert.event) <= this.now()) {
      this.consume(alert);
      log.info(`Dropping ${alert.event.id} from ${alert.sourceId}, the meeting has ended`);
      return;
    }

    log.info(
      `Firing ${alert.event.id} from ${alert.sourceId}, ${alert.leadMinutes} min before start`,
    );

    // Marked before dispatch, not after: a throw in the handler must not leave the alert
    // eligible to fire again on the next poll.
    // Not persisted again on a snoozed re-fire, whose key is already in `notified`.
    const firstFire = !this.notified.has(alert.key);
    this.notified.add(alert.key);
    this.rememberFired(alert);
    // A handler that throws must not leave a banner on screen that nothing knows how to
    // take back, so delivery defaults to true and is cleared only when the handler reports
    // that no banner was posted.
    this.consume(alert);
    if (firstFire) this.onNotified?.(alert.key);
    let posted = true;
    try {
      posted = this.onFire(alert) !== false;
    } finally {
      if (posted) this.rememberDelivered(alert);
    }
  }

  /**
   * Removes a fired alert from `waiting` and arms the next one.
   *
   * Runs before the handler, so a handler that throws does not leave the source with no
   * timer until the next poll.
   */
  private consume(alert: ScheduledAlert): void {
    const waiting = this.waiting.get(alert.sourceId);
    if (waiting?.delete(alert.key)) this.armNextWaiting(alert.sourceId);
  }

  private logDrop(alert: ScheduledAlert, lateMs: number): void {
    log.info(
      `Dropping ${alert.event.id} from ${alert.sourceId}, ${Math.round(lateMs / 60_000)} min late`,
    );
  }

  /** Bounded, because a long-running app fires a great many of these. */
  private rememberFired(alert: ScheduledAlert): void {
    this.recentlyFired.set(alert.key, alert);
    if (this.recentlyFired.size > 64) {
      const oldest = this.recentlyFired.keys().next().value;
      if (oldest !== undefined) this.recentlyFired.delete(oldest);
    }
  }

  private clearTimers(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}
