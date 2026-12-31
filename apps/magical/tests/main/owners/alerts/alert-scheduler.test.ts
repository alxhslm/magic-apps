import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  AlertScheduler,
  alertKey,
  isAlertable,
  type DeliveredAlert,
  type ScheduledAlert,
} from '../../../../src/main/owners/alerts/alert-scheduler.js';
import {
  RESPONSE_DECLINED,
  type NormalizedCalendarEvent,
} from '../../../../src/main/calendar-decoder.js';

const T0 = new Date('2026-09-15T09:00:00Z').getTime();

function event(overrides: Partial<NormalizedCalendarEvent> = {}): NormalizedCalendarEvent {
  return {
    id: 'evt',
    calendarIds: ['me@work.com'],
    summary: 'Standup',
    webUrl: '',
    created: null,
    updated: null,
    startTime: new Date(T0 + 10 * 60_000),
    endTime: new Date(T0 + 40 * 60_000),
    isAllDay: false,
    myResponseStatus: 3,
    eventType: 0,
    attendees: [],
    reminders: 'unknown',
    ...overrides,
  };
}

function makeScheduler(opts: Partial<ConstructorParameters<typeof AlertScheduler>[0]> = {}) {
  const fired: ScheduledAlert[] = [];
  const scheduler = new AlertScheduler({
    leadMinutes: 5,
    onFire: (a) => {
      fired.push(a);
    },
    now: () => Date.now(),
    ...opts,
  });
  return { scheduler, fired };
}

describe("an event's own notification time", () => {
  it('is used instead of the global lead', () => {
    const { scheduler } = makeScheduler({ leadMinutes: 10 });
    // Starts at T0+10min; an 8-minute warning is due 2 minutes from now.
    scheduler.schedule('src', [event({ reminders: [8] })]);
    const [alert] = scheduler.pending();
    expect(alert.leadMinutes).toBe(8);
    expect(alert.fireAt.getTime()).toBe(T0 + 2 * 60_000);
  });

  it('takes the earliest when an event carries several', () => {
    const { scheduler } = makeScheduler({ leadMinutes: 10 });
    // Within the arming horizon: 20 minutes out, so a 15-minute warning is 5 away.
    scheduler.schedule('src', [
      event({ startTime: new Date(T0 + 20 * 60_000), reminders: [15, 5] }),
    ]);
    expect(scheduler.pending()[0].leadMinutes).toBe(15);
  });

  it('falls back to the global lead when the event states none', () => {
    const { scheduler } = makeScheduler({ leadMinutes: 7 });
    scheduler.schedule('src', [event({ startTime: new Date(T0 + 12 * 60_000) })]);
    expect(scheduler.pending()[0].leadMinutes).toBe(7);
  });

  it('is not disturbed when the global lead changes', () => {
    const { scheduler } = makeScheduler({ leadMinutes: 10 });
    const own = event({ startTime: new Date(T0 + 15 * 60_000), reminders: [8] });
    scheduler.schedule('src', [own]);
    scheduler.setLeadMinutes(30);
    scheduler.schedule('src', [own]);
    expect(scheduler.pending()[0].leadMinutes).toBe(8);
  });
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});
afterEach(() => vi.useRealTimers());

describe('alertKey', () => {
  it('distinguishes occurrences of a recurring series', () => {
    // Every occurrence of a weekly standup shares an event id; keying on that alone
    // would alert once and stay silent for the rest of the year.
    const a = alertKey(event({ instanceId: 'series_R20260915T090000' }), 5, 'src');
    const b = alertKey(event({ instanceId: 'series_R20260922T090000' }), 5, 'src');
    expect(a).not.toBe(b);
  });

  it('treats a rescheduled meeting as a new alert', () => {
    const a = alertKey(event(), 5, 'src');
    const b = alertKey(event({ startTime: new Date(T0 + 60 * 60_000) }), 5, 'src');
    expect(a).not.toBe(b);
  });

  it('separates the same event arriving from two sources', () => {
    expect(alertKey(event(), 5, 'google:a')).not.toBe(alertKey(event(), 5, 'eventkit'));
  });
});

describe('isAlertable', () => {
  it('skips all-day events, which have no moment to be early for', () => {
    expect(isAlertable(event({ isAllDay: true }))).toBe(false);
  });

  it('still alerts on an unanswered invitation', () => {
    // It is on the calendar until it is not; silence is the wrong default for a meeting
    // about to start.
    expect(isAlertable(event({ myResponseStatus: 0 }))).toBe(true);
  });

  it('skips a meeting the user declined', () => {
    expect(isAlertable(event({ myResponseStatus: RESPONSE_DECLINED }))).toBe(false);
  });

  it('alerts on an unmeasured response code rather than guessing it means declined', () => {
    // `2` is presumably tentative and has never been observed. Dropping an alert on a
    // guess is a missed meeting; one extra banner is not.
    expect(isAlertable(event({ myResponseStatus: 2 }))).toBe(true);
  });

  it('alerts on an event the user is not a guest of', () => {
    expect(isAlertable(event({ myResponseStatus: 'notInvited' }))).toBe(true);
  });

  it('skips an event when every calendar holding it has its alerts disabled', () => {
    const e = event({ calendarIds: ['muted_cal'] });
    expect(isAlertable(e, ['muted_cal'])).toBe(false);
    expect(isAlertable(e, new Set(['muted_cal']))).toBe(false);
    expect(isAlertable(e, ['other_cal'])).toBe(true);
    expect(isAlertable(e, [])).toBe(true);
  });

  it('alerts on an event one of whose calendars is still on', () => {
    // A meeting the user is in sits on their own calendar as well as on the one that
    // created it; muting that one is not a request to miss the meeting.
    const e = event({ calendarIds: ['recruiting_cal', 'me@work.com'] });
    expect(isAlertable(e, ['recruiting_cal'])).toBe(true);
    expect(isAlertable(e, ['recruiting_cal', 'me@work.com'])).toBe(false);
  });
});

describe('AlertScheduler', () => {
  it('fires at the exact lead time, not on a tick boundary', () => {
    const { scheduler, fired } = makeScheduler();
    scheduler.schedule('src', [event()]);

    vi.advanceTimersByTime(5 * 60_000 - 1);
    expect(fired).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(fired).toHaveLength(1);
    expect(fired[0].fireAt.getTime()).toBe(T0 + 5 * 60_000);
  });

  it('fires once even when scheduled repeatedly by successive polls', () => {
    const { scheduler, fired } = makeScheduler();
    for (let i = 0; i < 5; i++) scheduler.schedule('src', [event()]);
    vi.advanceTimersByTime(10 * 60_000);
    expect(fired).toHaveLength(1);
  });

  it('does not replay alerts already notified in an earlier run', () => {
    const key = alertKey(event(), 5, 'src');
    const { scheduler, fired } = makeScheduler({ alreadyNotified: [key] });
    scheduler.schedule('src', [event()]);
    vi.advanceTimersByTime(10 * 60_000);
    expect(fired).toHaveLength(0);
  });

  it('reports each fired key so it can be persisted', () => {
    const notified: string[] = [];
    const { scheduler } = makeScheduler({ onNotified: (k) => notified.push(k) });
    scheduler.schedule('src', [event()]);
    vi.advanceTimersByTime(10 * 60_000);
    expect(notified).toEqual([alertKey(event(), 5, 'src')]);
  });

  it('drops an alert when the meeting leaves the window', () => {
    const { scheduler, fired } = makeScheduler();
    scheduler.schedule('src', [event()]);
    expect(scheduler.pending()).toHaveLength(1);

    // Cancelled in Google, so it is absent from the next poll.
    scheduler.schedule('src', []);
    vi.advanceTimersByTime(10 * 60_000);
    expect(fired).toHaveLength(0);
  });

  it('fires a distant event on time without waiting for another poll', () => {
    const { scheduler, fired } = makeScheduler();
    scheduler.schedule('src', [event({ startTime: new Date(T0 + 6 * 60 * 60_000) })]);

    vi.advanceTimersByTime(6 * 60 * 60_000 - 5 * 60_000 - 1);
    expect(fired).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(fired).toHaveLength(1);
    expect(fired[0].fireAt.getTime()).toBe(T0 + 6 * 60 * 60_000 - 5 * 60_000);
  });

  it('fires an alert that was beyond the horizon when the last poll saw it', () => {
    // The battery cadence is fifteen minutes, so an alert due in eleven would be past its
    // late tolerance by the next poll. Nothing polls in between here.
    const { scheduler, fired } = makeScheduler();
    const due = event({ startTime: new Date(T0 + 16 * 60_000) });
    scheduler.schedule('src', [due]);

    vi.advanceTimersByTime(11 * 60_000);
    expect(fired).toHaveLength(1);
    expect(fired[0].fireAt.getTime()).toBe(T0 + 11 * 60_000);

    // The poll that follows finds it already fired, and does not ring it again.
    vi.advanceTimersByTime(4 * 60_000);
    scheduler.schedule('src', [due]);
    expect(fired).toHaveLength(1);
  });

  it('promotes the next alert beyond the horizon when the first one fires', () => {
    // Both are due between the last poll and the next, so only promoting the second keeps
    // it on time; leaving it to the poll would drop it as late.
    const { scheduler, fired } = makeScheduler();
    scheduler.schedule('src', [
      event({ id: 'a', startTime: new Date(T0 + 16 * 60_000) }),
      event({ id: 'b', startTime: new Date(T0 + 17 * 60_000) }),
    ]);

    vi.advanceTimersByTime(12 * 60_000);
    expect(fired.map((f) => f.event.id)).toEqual(['a', 'b']);
    expect(fired.map((f) => f.fireAt.getTime())).toEqual([T0 + 11 * 60_000, T0 + 12 * 60_000]);
  });

  it('drops a waiting alert when the meeting leaves the window', () => {
    const { scheduler, fired } = makeScheduler();
    const far = event({ startTime: new Date(T0 + 6 * 60 * 60_000) });
    scheduler.schedule('src', [far]);
    expect(vi.getTimerCount()).toBe(1);

    // Cancelled in Google, so it is absent from the next poll.
    scheduler.schedule('src', []);
    expect(vi.getTimerCount()).toBe(0);

    vi.advanceTimersByTime(6 * 60 * 60_000);
    expect(fired).toHaveLength(0);
  });

  it('carries a year of events on one timer per source', () => {
    // The window reaches a year ahead. A re-check per event would be a wake-up per event
    // every ten minutes, so only the nearest one is timed.
    const { scheduler } = makeScheduler();
    const events = Array.from({ length: 200 }, (_, i) =>
      event({ id: `e${i}`, startTime: new Date(T0 + (i + 1) * 60 * 60_000) }),
    );
    scheduler.schedule('src', events);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('fires immediately for a meeting whose moment passed while asleep', () => {
    const { scheduler, fired } = makeScheduler();
    // Start 4 minutes out with a 5 minute lead: the alert moment is already a minute gone.
    scheduler.schedule('src', [event({ startTime: new Date(T0 + 4 * 60_000) })]);
    vi.advanceTimersByTime(0);
    expect(fired).toHaveLength(1);
  });

  it('stays silent for an alert that is long past', () => {
    const { scheduler, fired } = makeScheduler();
    scheduler.schedule('src', [event({ startTime: new Date(T0 - 40 * 60_000) })]);
    vi.advanceTimersByTime(60_000);
    expect(fired).toHaveLength(0);
  });

  it('drops a timer that fires on wake long after its moment', () => {
    // The timer's elapsed delay and the wall clock move independently after sleep: the
    // callback can run before `powerMonitor` emits resume, with the clock an hour ahead.
    let clock = T0;
    const { scheduler, fired } = makeScheduler({ now: () => clock });
    scheduler.schedule('src', [event()]);

    clock = T0 + 60 * 60_000;
    vi.advanceTimersByTime(5 * 60_000);

    expect(fired).toHaveLength(0);
  });

  it('posts one banner when a wake-triggered re-poll follows the late timer', () => {
    let clock = T0;
    const { scheduler, fired } = makeScheduler({ now: () => clock });
    scheduler.schedule('src', [event()]);

    clock = T0 + 6 * 60_000;
    vi.advanceTimersByTime(5 * 60_000);
    expect(fired).toHaveLength(1);

    // The resume handler reconciles and polls after the timer has already fired. Neither
    // may turn one meeting into two banners.
    scheduler.reconcile();
    scheduler.schedule('src', [event()]);
    vi.advanceTimersByTime(60 * 60_000);

    expect(fired).toHaveLength(1);
  });

  it('moves an armed alert with a meeting rescheduled by another device', () => {
    const { scheduler, fired } = makeScheduler();
    scheduler.schedule('src', [event()]);

    const moved = event({ startTime: new Date(T0 + 14 * 60_000) });
    scheduler.schedule('src', [moved]);

    // One alert, at the new moment: the old timer is not merely left beside the new one.
    expect(scheduler.pending()).toHaveLength(1);
    expect(scheduler.pending()[0].key).toBe(alertKey(moved, 5, 'src'));
    expect(scheduler.pending()[0].fireAt.getTime()).toBe(T0 + 9 * 60_000);

    vi.advanceTimersByTime(9 * 60_000);
    expect(fired).toHaveLength(1);
    expect(fired[0].event.startTime.getTime()).toBe(T0 + 14 * 60_000);
  });

  it('forgets an alert that reconcile finds too late', () => {
    const { scheduler, fired } = makeScheduler();
    scheduler.schedule('src', [event()]);

    // A wake an hour later clears the timer. Leaving the alert in `armed` would report it
    // as pending for ever, because schedule() keeps every key still in the window.
    vi.setSystemTime(T0 + 60 * 60_000);
    scheduler.reconcile();

    expect(scheduler.pending()).toHaveLength(0);
    vi.advanceTimersByTime(60_000);
    expect(fired).toHaveLength(0);
  });

  it('re-fires timers that a sleep left behind', () => {
    const { scheduler, fired } = makeScheduler();
    scheduler.schedule('src', [event()]);

    // setTimeout measures elapsed time, so a sleeping machine leaves timers behind the
    // wall clock. Jump the clock without running timers, as a resume does.
    vi.setSystemTime(T0 + 7 * 60_000);
    scheduler.reconcile();
    vi.advanceTimersByTime(0);

    expect(fired).toHaveLength(1);
  });

  it('snoozes a banner that has already fired, which is the real flow', () => {
    const { scheduler, fired } = makeScheduler();
    scheduler.schedule('src', [event()]);
    const key = scheduler.pending()[0].key;

    // The alert fires; the banner is on screen; the user presses Snooze.
    vi.advanceTimersByTime(5 * 60_000);
    expect(fired).toHaveLength(1);
    expect(scheduler.pending()).toHaveLength(0);

    expect(scheduler.snooze(key, 2)).toBe(true);
    vi.advanceTimersByTime(2 * 60_000);
    expect(fired).toHaveLength(2);
  });

  it('re-arms a snoozed alert without marking it done', () => {
    const { scheduler, fired } = makeScheduler();
    scheduler.schedule('src', [event()]);
    const key = scheduler.pending()[0].key;

    expect(scheduler.snooze(key, 2)).toBe(true);
    vi.advanceTimersByTime(2 * 60_000);
    expect(fired).toHaveLength(1);
  });

  it('does not re-fire the original alert on the poll after a snooze', () => {
    // A poll after a snooze must not re-fire the already-passed original fireAt; only
    // the snoozed re-fire may ring.
    const { scheduler, fired } = makeScheduler();
    // Start 8 minutes out with the default 5-minute lead: the alert fires at +3m.
    scheduler.schedule('src', [event({ startTime: new Date(T0 + 8 * 60_000) })]);
    const key = scheduler.pending()[0].key;

    vi.advanceTimersByTime(3 * 60_000);
    expect(fired).toHaveLength(1);

    // Snooze, then let a poll run before the snooze expires, as the report describes.
    expect(scheduler.snooze(key, 5)).toBe(true);
    scheduler.schedule('src', [event({ startTime: new Date(T0 + 8 * 60_000) })]);
    vi.advanceTimersByTime(10 * 60_000);

    // Exactly the original banner and the single snoozed re-fire, and the re-fire landed
    // on the snoozed moment, not the moment of the poll.
    expect(fired).toHaveLength(2);
    expect(fired[1].fireAt.getTime()).toBe(T0 + 3 * 60_000 + 5 * 60_000);
  });

  it('lets the user snooze the re-fired banner again', () => {
    const { scheduler, fired } = makeScheduler();
    scheduler.schedule('src', [event()]);
    const key = scheduler.pending()[0].key;

    // Original banner, below; first snooze at +2m; second at +3m after that.
    vi.advanceTimersByTime(5 * 60_000);
    expect(fired).toHaveLength(1);

    expect(scheduler.snooze(key, 2)).toBe(true);
    vi.advanceTimersByTime(2 * 60_000);
    expect(fired).toHaveLength(2);

    expect(scheduler.snooze(key, 3)).toBe(true);
    vi.advanceTimersByTime(3 * 60_000);
    expect(fired).toHaveLength(3);
    expect(fired[2].fireAt.getTime()).toBe(T0 + 10 * 60_000);
  });

  it('does not persist a snoozed key a second time', () => {
    const notified: string[] = [];
    const { scheduler, fired } = makeScheduler({ onNotified: (k) => notified.push(k) });
    scheduler.schedule('src', [event()]);
    const key = scheduler.pending()[0].key;

    vi.advanceTimersByTime(5 * 60_000);
    scheduler.snooze(key, 2);
    vi.advanceTimersByTime(2 * 60_000);

    expect(fired).toHaveLength(2);
    expect(notified).toEqual([key]);
  });

  it('keeps a snoozed re-fire through a reconcile', () => {
    // A wake or clock step between the snooze and its re-fire must not lose the re-fire.
    const { scheduler, fired } = makeScheduler();
    scheduler.schedule('src', [event()]);
    const key = scheduler.pending()[0].key;

    vi.advanceTimersByTime(5 * 60_000);
    expect(fired).toHaveLength(1);

    expect(scheduler.snooze(key, 2)).toBe(true);
    scheduler.reconcile();
    vi.advanceTimersByTime(2 * 60_000);

    expect(fired).toHaveLength(2);
    expect(fired[1].fireAt.getTime()).toBe(T0 + 7 * 60_000);
  });

  it('re-arms everything when the lead time changes', () => {
    const { scheduler, fired } = makeScheduler();
    scheduler.schedule('src', [event()]);

    scheduler.setLeadMinutes(1);
    expect(scheduler.pending()).toHaveLength(0);
    scheduler.schedule('src', [event()]);

    vi.advanceTimersByTime(9 * 60_000 - 1);
    expect(fired).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(fired).toHaveLength(1);
    expect(fired[0].leadMinutes).toBe(1);
  });

  it('keeps sources independent when one of them empties', () => {
    const { scheduler, fired } = makeScheduler();
    scheduler.schedule('google', [event({ id: 'g1' })]);
    scheduler.schedule('eventkit', [event({ id: 'k1' })]);
    expect(scheduler.pending()).toHaveLength(2);

    // EventKit reports nothing; Google's alert must survive.
    scheduler.schedule('eventkit', []);
    vi.advanceTimersByTime(10 * 60_000);
    expect(fired.map((a) => a.event.id)).toEqual(['g1']);
  });

  it('stops ringing for an account that has been removed', () => {
    const { scheduler, fired } = makeScheduler();
    scheduler.schedule('google:a', [event({ id: 'a1' })]);
    scheduler.schedule('google:b', [event({ id: 'b1' })]);

    // Signing an account out stops its polls, so schedule() will never prune it.
    scheduler.forget('google:a');
    expect(scheduler.pending().map((a) => a.event.id)).toEqual(['b1']);

    vi.advanceTimersByTime(10 * 60_000);
    expect(fired.map((a) => a.event.id)).toEqual(['b1']);
  });

  it('stops a waiting alert ringing for an account that has been removed', () => {
    const { scheduler, fired } = makeScheduler();
    scheduler.schedule('google:a', [
      event({ id: 'a1', startTime: new Date(T0 + 6 * 60 * 60_000) }),
    ]);
    expect(vi.getTimerCount()).toBe(1);

    scheduler.forget('google:a');
    expect(vi.getTimerCount()).toBe(0);

    vi.advanceTimersByTime(6 * 60 * 60_000);
    expect(fired).toHaveLength(0);
  });

  it('cannot snooze an alert belonging to a removed account', () => {
    const { scheduler } = makeScheduler();
    scheduler.schedule('google:a', [event({ id: 'a1' })]);
    const key = alertKey(event({ id: 'a1' }), 5, 'google:a');
    vi.advanceTimersByTime(10 * 60_000);

    scheduler.forget('google:a');
    // The banner may still be on screen; re-arming it would ring for an account that
    // is no longer signed in.
    expect(scheduler.snooze(key, 5)).toBe(false);
  });
});

describe('withdrawing a delivered banner', () => {
  /** Collects the two things a banner's life is observed through. */
  function trackingScheduler(opts: Partial<ConstructorParameters<typeof AlertScheduler>[0]> = {}) {
    const withdrawn: string[] = [];
    const delivered: DeliveredAlert[] = [];
    const { scheduler, fired } = makeScheduler({
      onWithdraw: (key) => withdrawn.push(key),
      onDelivered: (list) => {
        delivered.length = 0;
        delivered.push(...list);
      },
      ...opts,
    });
    return { scheduler, fired, withdrawn, delivered };
  }

  /** A record as the previous run's `alert-state.json` holds it. */
  const record = (overrides: Partial<DeliveredAlert> = {}): DeliveredAlert => ({
    key: alertKey(event(), 5, 'src'),
    sourceId: 'src',
    eventId: 'evt',
    startTime: T0 + 10 * 60_000,
    endTime: T0 + 40 * 60_000,
    ...overrides,
  });

  /** Schedules the meeting and lets its banner post. */
  function deliver(scheduler: AlertScheduler, meeting = event()): string {
    scheduler.schedule('src', [meeting]);
    const key = scheduler.pending()[0].key;
    vi.advanceTimersByTime(5 * 60_000);
    return key;
  }

  it('takes the banner back when the meeting ends', () => {
    const { scheduler, fired, withdrawn } = trackingScheduler();
    const key = deliver(scheduler);
    expect(fired).toHaveLength(1);
    expect(withdrawn).toEqual([]);

    // The meeting ends at T0+40m, half an hour after its banner was posted.
    vi.advanceTimersByTime(35 * 60_000 - 1);
    expect(withdrawn).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(withdrawn).toEqual([key]);
  });

  it('does not record a banner the handler suppressed', () => {
    const { scheduler, delivered } = trackingScheduler({ onFire: () => false });
    scheduler.schedule('src', [event()]);
    vi.advanceTimersByTime(5 * 60_000);

    expect(scheduler.deliveredAlerts()).toEqual([]);
    expect(delivered).toEqual([]);
  });
  it('takes the banner back when the meeting is deleted', () => {
    const { scheduler, withdrawn } = trackingScheduler();
    const key = deliver(scheduler);

    // Cancelled in Google, so the next poll does not carry it.
    scheduler.schedule('src', []);
    expect(withdrawn).toEqual([key]);
    expect(scheduler.deliveredAlerts()).toEqual([]);
  });

  it('takes the banner back when the meeting is declined', () => {
    const { scheduler, withdrawn } = trackingScheduler();
    const key = deliver(scheduler);

    scheduler.schedule('src', [event({ myResponseStatus: RESPONSE_DECLINED })]);
    expect(withdrawn).toEqual([key]);
  });

  it('takes the banner back when the meeting is moved to another time', () => {
    const { scheduler, withdrawn } = trackingScheduler();
    const key = deliver(scheduler);

    // Rescheduled by another device. The moved meeting carries an alert key of its own, so
    // the banner can only be matched to it by the meeting it names.
    scheduler.schedule('src', [
      event({ startTime: new Date(T0 + 4 * 60 * 60_000), endTime: new Date(T0 + 5 * 60 * 60_000) }),
    ]);
    expect(withdrawn).toEqual([key]);
  });

  it('leaves the banner alone while the meeting is still on the calendar', () => {
    const { scheduler, fired, withdrawn } = trackingScheduler();
    deliver(scheduler);

    scheduler.schedule('src', [event()]);
    expect(withdrawn).toEqual([]);
    expect(scheduler.deliveredAlerts()).toHaveLength(1);
    // Nothing about the banner changed, so nothing about it is rung or dropped a second time.
    expect(fired).toHaveLength(1);
  });

  it('keeps the banner when only the lead time changed underneath it', () => {
    const { scheduler, withdrawn, delivered } = trackingScheduler();
    deliver(scheduler);

    scheduler.setLeadMinutes(10);
    scheduler.schedule('src', [event()]);

    // The delivered record is matched by the meeting, not by the key it was posted under, so
    // a new lead time cannot mistake a banner on screen for a stale one.
    expect(withdrawn).toEqual([]);
    expect(delivered).toHaveLength(1);
  });

  it('takes the banner back when the user presses a button on it', () => {
    const { scheduler, withdrawn } = trackingScheduler();
    const key = deliver(scheduler);

    expect(scheduler.withdrawDelivered(key)).toBe(true);
    expect(withdrawn).toEqual([key]);
    // A second press has nothing left to take back.
    expect(scheduler.withdrawDelivered(key)).toBe(false);
    expect(withdrawn).toEqual([key]);
  });

  it('takes the snoozed banner back on the press, then posts a fresh one at the snoozed moment', () => {
    const { scheduler, fired, withdrawn } = trackingScheduler();
    const key = deliver(scheduler);
    expect(fired).toHaveLength(1);

    scheduler.withdrawDelivered(key);
    expect(scheduler.snooze(key, 5)).toBe(true);
    expect(withdrawn).toEqual([key]);

    // The fresh banner lands on the snoozed moment, under the same key, and is withdrawn at
    // the end of the meeting like the first one.
    vi.advanceTimersByTime(5 * 60_000);
    expect(fired).toHaveLength(2);
    expect(fired[1].key).toBe(key);
    expect(withdrawn).toEqual([key]);

    vi.advanceTimersByTime(30 * 60_000);
    expect(withdrawn).toEqual([key, key]);
  });

  it('does not post a snoozed banner for a meeting that has already ended', () => {
    const { scheduler, fired, withdrawn } = trackingScheduler();
    const key = deliver(
      scheduler,
      event({ startTime: new Date(T0 + 10 * 60_000), endTime: new Date(T0 + 20 * 60_000) }),
    );
    expect(fired).toHaveLength(1);

    // Snoozed past the end of the meeting: a banner for it would be a false alarm, and one
    // taken back in the same instant is a flash of it.
    expect(scheduler.snooze(key, 20)).toBe(true);
    vi.advanceTimersByTime(20 * 60_000);

    // One banner, taken back at the end of the meeting; the snoozed moment passes silently.
    expect(fired).toHaveLength(1);
    expect(withdrawn).toEqual([key]);
  });

  it('reports the delivered banner so it can be persisted', () => {
    const { scheduler, delivered } = trackingScheduler();
    const key = deliver(scheduler);

    expect(delivered).toEqual([
      {
        key,
        sourceId: 'src',
        eventId: 'evt',
        startTime: T0 + 10 * 60_000,
        endTime: T0 + 40 * 60_000,
      },
    ]);
  });

  it('takes back a banner from a previous run that outlived its meeting', () => {
    // The app was closed through the end of the meeting, or through an answer given in
    // Google; this run's first look at the wall clock is all it has.
    const previous = record({
      startTime: T0 - 3 * 3_600_000,
      endTime: T0 - 2 * 3_600_000,
    });
    const { scheduler, withdrawn } = trackingScheduler({ alreadyDelivered: [previous] });

    scheduler.reconcile();

    expect(withdrawn).toEqual([previous.key]);
    expect(scheduler.deliveredAlerts()).toEqual([]);
  });

  it('arms a banner from a previous run for the end of its meeting', () => {
    const previous = record();
    const { scheduler, withdrawn } = trackingScheduler({ alreadyDelivered: [previous] });

    scheduler.reconcile();
    expect(withdrawn).toEqual([]);

    // No poll is needed: launching into an outage still takes the banner back on time.
    vi.advanceTimersByTime(40 * 60_000);
    expect(withdrawn).toEqual([previous.key]);
  });

  it('takes the banner back on resume after a sleep that carried the clock past the end', () => {
    const { scheduler, withdrawn } = trackingScheduler();
    const key = deliver(scheduler);

    // The machine slept through the end of the meeting, so the timer is an hour behind.
    vi.setSystemTime(T0 + 60 * 60_000);
    scheduler.reconcile();

    expect(withdrawn).toEqual([key]);
  });

  it('takes the banner back when its end timer fires behind the wall clock', () => {
    const { scheduler, withdrawn } = trackingScheduler();
    const key = deliver(scheduler);

    // An overdue timer can run before the resume handler does, so it judges itself against
    // the clock rather than trusting the delay it was armed with.
    vi.setSystemTime(T0 + 60 * 60_000);
    vi.advanceTimersByTime(10 * 60_000);

    expect(withdrawn).toEqual([key]);
  });

  it('keeps the banner when the clock moves backwards under it', () => {
    const { scheduler, withdrawn } = trackingScheduler();
    const key = deliver(scheduler);

    vi.setSystemTime(T0 + 60_000);
    scheduler.reconcile();
    // The end timer comes due by elapsed time while the wall clock still has half an hour of
    // meeting left, so it waits for the moment again rather than taking the banner back early.
    vi.advanceTimersByTime(10 * 60_000);
    expect(withdrawn).toEqual([]);

    vi.setSystemTime(T0 + 40 * 60_000);
    scheduler.reconcile();
    expect(withdrawn).toEqual([key]);
  });

  it('takes the banner back when its account is removed', () => {
    const { scheduler, withdrawn } = trackingScheduler();
    scheduler.schedule('google:a', [event({ id: 'a1' })]);
    const key = scheduler.pending()[0].key;
    vi.advanceTimersByTime(5 * 60_000);

    scheduler.forget('google:a');

    // A banner naming an account that is gone is one whose buttons act as nobody.
    expect(withdrawn).toEqual([key]);
    expect(scheduler.deliveredAlerts()).toEqual([]);
  });

  it('keeps the delivered records bounded', () => {
    const { scheduler, fired } = trackingScheduler();
    const meetings = Array.from({ length: 70 }, (_, i) =>
      event({
        id: `e${i}`,
        startTime: new Date(T0 + 10 * 60_000 + i * 1000),
        endTime: new Date(T0 + 30 * 60_000 + i * 1000),
      }),
    );
    scheduler.schedule('src', meetings);
    vi.advanceTimersByTime(5 * 60_000 + 70_000);
    expect(fired).toHaveLength(70);

    const held = scheduler.deliveredAlerts();
    expect(held).toHaveLength(64);
    // The six nearest their end went, since they had the least left to withdraw.
    expect(held.map((d) => d.eventId)).not.toContain('e0');
    expect(held.map((d) => d.eventId)).toContain('e69');
  });
});
