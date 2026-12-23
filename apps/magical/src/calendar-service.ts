import { app, dialog, powerMonitor } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { createLogger, redactUrl } from '@magic-apps/core/logger';
import {
  parseAccountId,
  readSecretFile,
  writeSecretFile,
  findAccountByIdOrEmail,
  deepLinkFailureReport,
  showDeepLinkFailureDialog,
  PollCadence,
  type AccountId,
} from '@magic-apps/core';
import { prepareNotifications, withdrawNotifications } from '@magic-apps/core/notifications';

import { CalendarCache, type EventsByAccount, type TimeRange } from './calendar-cache.js';
import { CalendarPoller, classifyFailure, type SourceHealth } from './calendar-poller.js';
import { TasksPoller } from './tasks-poller.js';
import { EVENT_TYPE, type NormalizedCalendarEvent } from './calendar-decoder.js';
import { expandRecurringEvents } from './calendar-recurrence.js';
import { localDayRange } from './calendar-visible-range.js';
import { duplicateMeetingWarning, findDuplicateMeetings } from './event-duplicates.js';
import { AlertScheduler, type DeliveredAlert, type ScheduledAlert } from './alert-scheduler.js';
import {
  dispatchAlert,
  dispatchInvite,
  formatInviteLine,
  setAlertActionHandler,
} from './notification-manager.js';
import {
  InviteWatcher,
  inviteKey,
  type PendingInvite,
  type RsvpResponse,
} from './invite-watcher.js';
import type { RevealOutcome, RsvpOutcome } from './accounts-manager.js';
import type { RsvpTiming } from './calendar-actions/index.js';
import { updateDockBadge } from './dock.js';
import { isCalendarSilencedByFocus } from './focus-filter-manager.js';
import { updateNativeToolbarInvites } from './native-toolbar.js';
import { uiString } from './strings.js';
import {
  accountForEid,
  buildEventLink,
  DEEP_LINK_FAILURE_KEYS,
  decodeEid,
  eventEid,
  isWellFormedEid,
  parseEventLink,
  resolveToCalendarUrl,
  resolveToEventEditUrl,
  type EventLinkAction,
} from './event-links.js';
import type { MagicalSettings } from './settings-store.js';
import type { CalendarAccount } from './accounts.js';
import {
  calendarAlertKey,
  pollableCalendarIds,
  resolveCanonicalCalendarId,
  resolvePrimaryEmail,
} from './calendars.js';

const log = createLogger('CalendarService');

/**
 * calendar-service.ts
 *
 * Owns the loop: poll each account, hand the events to the scheduler, post what fires,
 * and act on what the user presses.
 *
 * Kept out of `main.ts` because it is a subsystem with its own lifecycle rather than
 * another line of app setup. See `docs/magical/notifications.md`.
 */

/**
 * `docs/magical/calendar-sync.md#triggers`: often enough to catch a new meeting, rare enough to ignore.
 *
 * Battery-aware, as Magimail's `atom-poller.ts` is. A calendar changes far less often
 * than a mailbox, so both intervals are much longer than Magimail's.
 */
const POLL_INTERVAL_AC_MS = 5 * 60 * 1000;
const POLL_INTERVAL_BATTERY_MS = 15 * 60 * 1000;

/** How far past and ahead to fetch in the baseline window. */
const WINDOW_DAYS_PAST = 90;
const WINDOW_DAYS_AHEAD = 365;

/**
 * When a source is considered stale.
 *
 * Deliberately several poll intervals, so one transient failure is not an alarm, but
 * well under the time it takes to miss a day of meetings.
 */
const STALE_AFTER_MS = 20 * 60 * 1000;

/** Bounded so a long-lived install does not grow the file without limit. */
const MAX_REMEMBERED_ALERTS = 500;

/**
 * How many invitation banners are remembered for withdrawal.
 *
 * A banner is tracked from the moment it is posted until its invitation stops being pending,
 * so the set holds the invitations the user has actually been told about rather than the
 * whole pile. The cap is what stops a corrupt or clock-driven run growing the file for ever.
 */
const MAX_DELIVERED_INVITES = 64;

/**
 * Backoff for a poll in which every account failed.
 *
 * Doubles per consecutive failed round and is capped, so a signed-out account or a dead
 * network is retried at a decreasing rate rather than at full cadence forever. A round in
 * which any account succeeded resets it, because one broken account must not slow the
 * others down.
 */
const BACKOFF_CAP_MS = 60 * 60 * 1000;

/** Ignore a focus re-poll this soon after the last one, so window switching is free. */
const FOCUS_POLL_MIN_GAP_MS = 60 * 1000;

/** How often to retry an action held back while the user edits, and when to give up. */
const HELD_RETRY_MS = 5_000;
const HELD_EXPIRY_MS = 15 * 60 * 1000;

/**
 * An `NSMenu` is as wide as its widest item, so one interview title with two names in it
 * stretches the whole dropdown across the window. Cut at a width that holds an ordinary
 * meeting title whole.
 */
const MAX_INVITE_TITLE = 40;

export function truncateTitle(title: string, limit = MAX_INVITE_TITLE): string {
  const trimmed = title.trim();
  if (trimmed.length <= limit) return trimmed;
  // Back off to a word boundary when there is one near the cut, so the tail is not a
  // half word; fall back to a hard cut for a long unbroken token.
  const hard = trimmed.slice(0, limit);
  const lastSpace = hard.lastIndexOf(' ');
  const body = lastSpace > limit - 12 ? hard.slice(0, lastSpace) : hard;
  return `${body.trimEnd()}\u2026`;
}

/**
 * When an invitation starts, for the line under its title.
 *
 * The wording itself is `formatInviteLine` in `notification-manager.ts`, which the invitation
 * banner shares so one meeting cannot read two ways.
 */
export function formatInviteWhen(event: NormalizedCalendarEvent, now = new Date()): string {
  return formatInviteLine(event.startTime, event.isAllDay, now);
}

/**
 * An action pressed while the user was mid-edit, waiting for them to finish.
 *
 * Answering and deleting are held rather than dropped, for the same reason: a button
 * that does nothing is the same class of failure as an alert that never fires. Both
 * live in one queue because they are held for the same reason, retried on the same
 * clock, and given up on at the same point.
 *
 * Revealing is deliberately not here. It asks to look at something now, and pulling
 * the view somewhere five minutes after the press is worse than not moving at all.
 */
interface HeldAction {
  key: string;
  accountId: AccountId;
  eid: string;
  startTime: Date;
  intent: RsvpResponse | 'delete' | 'complete';
  /** How the cache knows a deleted event, so the popover can be put back on expiry. */
  eventId?: string;
  /** Kept so a retried delete withholds the editor fallback a task has no route for. */
  isTask?: boolean;
  /**
   * The state a held `complete` should leave the task in. Both directions share one
   * intent, and so one key, which is what lets a tick and an untick queued on the same
   * task settle on whichever the user asked for last.
   */
  completed?: boolean;
}

interface PersistedState {
  notified: string[];
  /**
   * Invitations that arrived and are still waiting.
   *
   * Persisted because the badge it feeds outlives the process: quit with two unanswered
   * arrivals and the badge must still read 2 on the next launch, which a set rebuilt from
   * scratch cannot do. Every invitation in the window is by then merely pending, and
   * nothing distinguishes the two that arrived.
   */
  activeArrivals?: string[];
  /**
   * Banners delivered and possibly still on screen.
   *
   * Persisted because a banner outlives the process: the meeting it names can end, be
   * declined, be moved or be deleted while the app is closed, and the next launch is the
   * first chance to take it back.
   */
  deliveredAlerts?: DeliveredAlert[];
  /** Invitation banners delivered, by the key they were posted with; see `deliveredAlerts`. */
  deliveredInvites?: string[];
}

/** Whether a persisted record is a whole `DeliveredAlert`; a damaged one is dropped. */
function isDeliveredAlert(value: unknown): value is DeliveredAlert {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<DeliveredAlert>;
  return (
    typeof record.key === 'string' &&
    typeof record.sourceId === 'string' &&
    typeof record.eventId === 'string' &&
    typeof record.startTime === 'number' &&
    Number.isFinite(record.startTime) &&
    typeof record.endTime === 'number' &&
    Number.isFinite(record.endTime)
  );
}

export class CalendarService {
  private pollers = new Map<AccountId, CalendarPoller>();
  private tasksPollers = new Map<AccountId, TasksPoller>();
  private scheduler: AlertScheduler;
  private cadence: PollCadence;
  private notified: string[] = [];
  private arrivals: string[] = [];
  /** Delivered alert banners still able to be taken back; the scheduler owns their expiry. */
  private deliveredAlerts: DeliveredAlert[] = [];
  /** Delivered invitation banners, by the key each was posted with. */
  private deliveredInvites: string[] = [];
  private badgeMode: MagicalSettings['dockBadgeMode'] = 'allPending';
  private staleReported = new Set<AccountId>();
  private lastPollAt = 0;
  /** When this process started, as the fallback age for a source that has never read. */
  private readonly startedAt = Date.now();
  private lastUtcOffset: number | null = null;
  /** Logged only when it changes, since it is the same on most polls. */
  private lastPendingInvites = -1;
  private lastUnreadInvites = -1;
  private activeAccountId: AccountId | undefined;
  private invites: InviteWatcher;
  /** Actions pressed while the user was editing, waiting for the editor to close. */
  private heldActions = new Map<string, HeldAction & { queuedAt: number }>();
  private heldTimer: ReturnType<typeof setInterval> | null = null;
  private cache: CalendarCache;
  /**
   * Duplicate meetings already reported, so the canary warns once per meeting rather than
   * on every poll. Bounded below, because a corrupt payload can invent them endlessly.
   */
  private reportedDuplicates = new Set<string>();
  /** Timestamp of the most-recently-started `pollAll` — used by `refreshIfStale`. */
  private lastPollStartedAt: number | null = null;
  public onEventsUpdated?: (events: EventsByAccount) => void;

  /** All cached events by account, as a fresh map and arrays; event objects are read-only. */
  public getEvents(): EventsByAccount {
    return this.cache.snapshot();
  }

  public getEventsFor(accountId: AccountId): readonly NormalizedCalendarEvent[] {
    return [...this.cache.eventsFor(accountId)];
  }

  public findEvent(accountId: AccountId, eventId: string): NormalizedCalendarEvent | undefined {
    return this.cache.findEvent(accountId, eventId);
  }

  public findEventByEid(accountId: AccountId, eid: string): NormalizedCalendarEvent | undefined {
    const linkedId = decodeEid(eid)?.eventId;
    return this.cache
      .eventsFor(accountId)
      .find(
        (event) => eventEid(event) === eid || (linkedId !== undefined && event.id === linkedId),
      );
  }

  /**
   * Answers an invitation named by the event, which is all the menu bar popover knows.
   *
   * `sendRsvp` is keyed by invitation, so the key has to come from somewhere. It is
   * derived from the event rather than looked up in the outstanding pile, because an
   * invitation the pile is not tracking must still be answerable: one outside the polled
   * window, or one that arrived before its source was seeded. `resolve` then finds nothing
   * to drop, which is the only difference.
   */
  public async answerRsvp(
    accountId: AccountId,
    eventId: string,
    response: RsvpResponse,
  ): Promise<void> {
    const event = this.findEvent(accountId, eventId);
    if (!event) {
      log.warn(`nothing cached as ${eventId} on ${accountId}; cannot answer it`);
      return;
    }

    const sourceId = `google:${accountId}`;
    await this.deliverRsvp({ event, sourceId, key: inviteKey(event, sourceId) }, response);
  }

  public async deleteEvent(accountId: AccountId, eventId: string): Promise<boolean> {
    const event = this.findEvent(accountId, eventId);
    if (!event) return false;

    const eid = eventEid(event);
    if (!eid || !this.performDelete) {
      log.warn(
        `cannot delete event ${eventId} in background without eid/handler; opening in window`,
      );
      this.openDeepLink(buildEventLink(event, accountId));
      return false;
    }

    // Optimistically remove from the cache so the popover immediately updates
    this.cache.removeEvent(accountId, eventId);
    this.onEventsUpdated?.(this.getEvents());

    const outcome = await this.performDelete(
      accountId,
      eid,
      event.startTime,
      event.eventType === EVENT_TYPE.TASK,
    );
    if (outcome === 'failed') {
      log.warn(`background delete failed for ${eventId}; opening in window`);
      this.openDeepLink(buildEventLink(event, accountId));
      void this.pollNow();
      return false;
    }

    if (outcome === 'busy') {
      // Held rather than dropped, the same way an RSVP is. The event stays out of the
      // popover in the meantime, which is what the press asked for; giving up on it
      // later is what puts it back.
      log.info(`holding the delete of ${eventId}: the user is mid-edit`);
      this.holdAction({
        key: `delete:${accountId}:${eventId}`,
        accountId,
        eid,
        intent: 'delete',
        startTime: event.startTime,
        eventId,
        isTask: event.eventType === EVENT_TYPE.TASK,
      });
      return false;
    }

    log.info(`successfully deleted event ${eventId} in background`);
    void this.pollNow();
    return true;
  }

  /**
   * Ticks a task off in Google Tasks, or ticks it back open, from the menu bar.
   *
   * Nothing is taken out of the cache, unlike a delete. The range payload the calendar
   * poller reads carries no completion state at all; it is the Tasks poller that
   * corrects the optimistic write below, on the next sync that names the task.
   */
  public async setTaskCompleted(
    accountId: AccountId,
    eventId: string,
    completed: boolean,
  ): Promise<boolean> {
    const event = this.findEvent(accountId, eventId);
    if (!event) {
      log.warn(`nothing cached as ${eventId} on ${accountId}; cannot change it`);
      return false;
    }

    const eid = eventEid(event);
    if (!eid || !this.performComplete) {
      log.warn(`cannot change task ${eventId} in background without eid/handler; opening it`);
      this.openDeepLink(buildEventLink(event, accountId));
      return false;
    }

    const outcome = await this.performComplete(accountId, eid, event.startTime, completed);

    if (outcome === 'busy') {
      // Held rather than dropped, the same way a delete is: a menu item that does
      // nothing because the user happened to have an editor open is the failure this
      // queue exists for.
      log.info(
        `holding the ${completed ? 'completion' : 'reopening'} of ${eventId}: the user is mid-edit`,
      );
      this.holdAction({
        key: `complete:${accountId}:${eventId}`,
        accountId,
        eid,
        intent: 'complete',
        startTime: event.startTime,
        eventId,
        completed,
      });
      return false;
    }

    if (outcome === 'failed') {
      log.warn(
        `background ${completed ? 'completion' : 'reopening'} failed for ${eventId}; opening it in the window`,
      );
      this.openDeepLink(buildEventLink(event, accountId));
      return false;
    }

    log.info(`marked task ${eventId} ${completed ? 'complete' : 'open'} in background`);
    this.cache.applyLocalCompletion(accountId, event, completed);
    this.cache.persistEventCache();
    this.onEventsUpdated?.(this.getEvents());
    void this.pollNow();
    return true;
  }

  constructor(
    /** Reads the settings, injected so the service never reaches for the file itself. */
    private loadSettings: () => MagicalSettings,
    /** The shared link opener, injected so a test can observe where a call or link goes. */
    private openExternalUrl: (url: string, account?: CalendarAccount) => Promise<void>,
    private getAccounts: () => CalendarAccount[],
    private navigateAccount: (accountId: AccountId, url: string) => void,
    private performRsvp: (
      accountId: AccountId,
      eid: string,
      response: RsvpResponse,
      startTime: Date,
      timing?: RsvpTiming,
    ) => Promise<RsvpOutcome>,
    /** Optional so a test can build a service without a live view to drive. */
    private revealEvent?: (accountId: AccountId, eid: string, at: Date) => Promise<RevealOutcome>,
    private onHealthChanged?: (
      accountId: AccountId,
      health: SourceHealth,
      lastSuccessfulReadAt: Date | null,
    ) => void,
    private performDelete?: (
      accountId: AccountId,
      eid: string,
      startTime: Date,
      isTask: boolean,
    ) => Promise<'ok' | 'busy' | 'failed'>,
    private performComplete?: (
      accountId: AccountId,
      eid: string,
      startTime: Date,
      completed: boolean,
    ) => Promise<'ok' | 'busy' | 'failed'>,
    /** Ensures a window for a link before its account is looked up. Optional for tests. */
    private ensureWindowForLink?: (accountId?: AccountId) => void,
    /** Opens one event's editor in a window. Optional for tests. */
    private editEventInWindow?: (accountId: AccountId, eid: string) => boolean,
    /**
     * The window a failure dialog attaches to, so it is a sheet rather than a floating box.
     * Optional because a link or a join can arrive before the window exists, and a test has none.
     */
    private failureDialogWindow?: () => import('electron').BaseWindow | null,
  ) {
    const persisted = this.loadState();
    this.notified = persisted.notified;
    this.arrivals = persisted.activeArrivals ?? [];
    this.deliveredAlerts = persisted.deliveredAlerts ?? [];
    this.deliveredInvites = persisted.deliveredInvites ?? [];
    this.cache = new CalendarCache({
      getAccounts: this.getAccounts,
      loadedTtlMs: POLL_INTERVAL_AC_MS,
    });
    if (persisted.pruned) {
      this.persistState();
    }
    const settings = this.loadSettings();
    this.badgeMode = settings.dockBadgeMode;

    this.invites = new InviteWatcher(this.notified, (key) => this.rememberNotified(key), {
      known: this.arrivals,
      onChanged: (keys) => this.rememberArrivals(keys),
    });

    this.scheduler = new AlertScheduler({
      leadMinutes: settings.meetingAlertLeadMinutes,
      onFire: (alert) => this.onAlertFired(alert),
      alreadyNotified: this.notified,
      onNotified: (key) => this.rememberNotified(key),
      alreadyDelivered: this.deliveredAlerts,
      onWithdraw: (key) => withdrawNotifications([key]),
      onDelivered: (delivered) => this.rememberDeliveredAlerts(delivered),
    });

    this.cadence = new PollCadence({
      acIntervalMs: POLL_INTERVAL_AC_MS,
      batteryIntervalMs: POLL_INTERVAL_BATTERY_MS,
      backoffCapMs: BACKOFF_CAP_MS,
      poll: () => void this.pollAll(),
    });
  }

  public start(): void {
    prepareNotifications();
    setAlertActionHandler((action) => this.onAlertAction(action));
    this.setupPowerMonitor();

    this.syncPollers();
    // A banner delivered before the last quit may have outlived its meeting, or had its event
    // answered or moved, while the app was closed. Nothing is scheduled yet, so this is the
    // re-check that takes those back; it arms the rest for the end of their meetings.
    this.scheduler.reconcile();
    // Arm from what the last run cached, before the first poll has answered. Launching
    // into an outage otherwise means no alert fires until the network comes back, which
    // is the one thing this subsystem must not do; the already-notified set stops this
    // replaying anything that has already fired.
    this.rearmCachedAlerts();
    void this.pollAll();
  }

  public stop(): void {
    if (this.heldTimer) clearInterval(this.heldTimer);
    this.heldTimer = null;
    this.cadence.suspend();
    this.scheduler.dispose();
  }

  /** Polls now and re-arms, cancelling whatever was pending. */
  public pollNow(): void {
    this.cadence.clearTimer();
    void this.pollAll();
  }

  /**
   * Kicks off a background poll only when the last one was more than
   * `minIntervalMs` milliseconds ago and a poll is not already running.
   * Called on popover open so that events stay fresh without hammering
   * Google on rapid toggles.
   */
  public refreshIfStale(minIntervalMs = FOCUS_POLL_MIN_GAP_MS): void {
    if (this.cadence.polling) return;
    if (this.lastPollStartedAt === null || Date.now() - this.lastPollStartedAt > minIntervalMs) {
      void this.pollAll();
    }
  }

  /**
   * Re-polls when the user comes back to the window, unless one just ran.
   *
   * A closed lid is the common case and `powerMonitor` resume covers it, but switching
   * back from another app after a while is the one the user actually notices.
   */
  public pollOnFocus(): void {
    if (Date.now() - this.lastPollAt < FOCUS_POLL_MIN_GAP_MS) return;
    // Alongside the poll, not after it: the round takes about a second and a half.
    this.refreshViewedRange();
    this.pollNow();
  }

  /**
   * Triggers an accelerated poll in response to user actions in the Google Calendar web UI
   * (e.g. creating, updating, or deleting an event, or completing a task).
   *
   * Rate-limited with a write-settling delay so Google's backend has completed committing
   * the mutation before we query for the updated event range.
   */
  public requestImmediatePoll(_accountId?: string): void {
    this.cadence.requestHint();
  }

  /**
   * Rebuilds every timer when the machine's UTC offset changes.
   *
   * `fireAt` is an absolute instant and the scheduler compares epoch milliseconds, so a
   * new offset changes the local clock time of an alert, not the instant it fires. The
   * rebuild derives each timer from that unchanged instant and recalculates no alert
   * time. Electron has no timezone-change event, so the offset is compared on each poll;
   * a shift found a poll late still leaves every `fireAt` correct.
   */
  private checkTimezoneShift(): void {
    const offset = new Date().getTimezoneOffset();
    if (this.lastUtcOffset === null) {
      this.lastUtcOffset = offset;
      return;
    }
    if (offset === this.lastUtcOffset) return;

    log.info(`UTC offset moved from ${this.lastUtcOffset} to ${offset}; re-arming alerts`);
    this.lastUtcOffset = offset;
    this.scheduler.reconcile();
  }

  /** Feeds the power source into the poll cadence; resume re-arms alerts before polling. */
  private setupPowerMonitor(): void {
    try {
      if (typeof powerMonitor.isOnBatteryPower === 'function') {
        this.cadence.setOnBattery(powerMonitor.isOnBatteryPower(), false);
      }
    } catch {
      // Leave the AC default; a wrong guess only affects cadence.
    }

    powerMonitor.on('on-battery', () => this.cadence.setOnBattery(true));
    powerMonitor.on('on-ac', () => this.cadence.setOnBattery(false));
    powerMonitor.on('suspend', () => this.cadence.suspend());
    powerMonitor.on('resume', () => {
      this.cadence.resume();
      // Before polling, not after: setTimeout counts elapsed rather than wall-clock
      // time, so every armed alert is behind. A meeting that started while the lid was
      // shut still gets its banner if it is inside the late tolerance.
      this.scheduler.reconcile();
      void this.pollAll();
    });
  }

  /** Re-reads settings that affect scheduling. */
  public applySettings(): void {
    const settings = this.loadSettings();
    log.info(
      `Alerts ${settings.meetingAlertsEnabled ? 'on' : 'off'}, lead ${settings.meetingAlertLeadMinutes} min; re-arming`,
    );
    this.scheduler.setLeadMinutes(settings.meetingAlertLeadMinutes);
    this.applyBadgeSetting();
    this.rearmCachedAlerts();
    void this.pollAll();
  }

  /**
   * Re-arms the scheduler from cached events against the current disabledAlertCalendarIds.
   *
   * Drops timers for newly muted calendars and arms newly unmuted ones immediately,
   * without waiting for a network poll round-trip.
   */
  private rearmCachedAlerts(): void {
    if (!this.loadSettings().meetingAlertsEnabled) {
      for (const [accountId] of this.getEvents()) {
        const poller = this.pollers.get(accountId);
        const pollerId = poller?.id ?? `google:${accountId}`;
        this.scheduler.forget(pollerId);
      }
      return;
    }
    const disabled = new Set(this.loadSettings().disabledAlertCalendarIds);
    for (const [accountId, events] of this.getEvents()) {
      const poller = this.pollers.get(accountId);
      const pollerId = poller?.id ?? `google:${accountId}`;
      const account = this.getAccounts().find((a) => a.id === accountId);
      const alertable = events.filter((e) => !this.isCalendarAlertDisabled(e, account, disabled));
      this.scheduler.schedule(pollerId, alertable);
    }
  }

  /**
   * Whether the active macOS Focus filter silences every calendar this invitation is on.
   *
   * Only the Dock badge asks. The banner is dropped where it would be posted, and the
   * popover hides a calendar by the set pushed to it in `tray.update`.
   */
  private isSilencedByFocus(invite: PendingInvite): boolean {
    const accountId = parseAccountId(invite.sourceId.replace(/^google:/, ''));
    if (!accountId) {
      log.warn('Ignoring an invitation silence check with no valid account id');
      return false;
    }
    const account = this.getAccounts().find((a) => a.id === accountId);
    return (
      invite.event.calendarIds.length > 0 &&
      invite.event.calendarIds.every((id) => isCalendarSilencedByFocus(id, accountId, account))
    );
  }

  /**
   * Redraws what a Focus filter changes, without re-polling or re-arming anything.
   *
   * Deliberately lighter than `applySettings`: a Focus decides what is worth interrupting
   * for, not what is scheduled. The alerts stay armed, so one turning off part-way through
   * the day leaves every remaining meeting still able to fire.
   */
  public applyFocusFilter(): void {
    this.publishPending();
  }

  /**
   * Whether the user has muted every calendar this event is on.
   *
   * Every rather than any: an event held by a muted calendar and an unmuted one is still on
   * the unmuted one, and muting a calendar of meetings someone else runs should not take
   * the alert off a meeting the user is in.
   *
   * A mute names the account as well as the calendar, because Google gives Birthdays,
   * Tasks and each locale's holidays the same id in every account. A bare calendar id is
   * the older shape and still mutes in every account, so a mute saved before this change
   * keeps working; `calendarAlertKey` is the composite the Settings window writes now.
   */
  private isCalendarAlertDisabled(
    event: NormalizedCalendarEvent,
    account: CalendarAccount | undefined,
    disabledCalendars: Set<string>,
  ): boolean {
    if (disabledCalendars.size === 0 || event.calendarIds.length === 0) return false;
    const accountId = account?.id;
    return event.calendarIds.every((id) => {
      const canonical = resolveCanonicalCalendarId(id, account);
      if (disabledCalendars.has(id) || disabledCalendars.has(canonical)) return true;
      if (!accountId) return false;
      return (
        disabledCalendars.has(calendarAlertKey(accountId, id)) ||
        disabledCalendars.has(calendarAlertKey(accountId, canonical))
      );
    });
  }

  /**
   * Re-reads what the Dock badge should count, and redraws it.
   *
   * Deliberately lighter than `applySettings`: nothing about the pile has changed, only
   * which part of it is worth a number, so there is nothing to re-poll or re-arm.
   */
  public applyBadgeSetting(): void {
    this.badgeMode = this.loadSettings().dockBadgeMode;
    this.publishPending();
  }

  /** Rebuilds pollers after accounts are added, removed or their calendars discovered. */
  public syncPollers(): void {
    const accounts = this.getAccounts();
    const live = new Set(accounts.map((a) => a.id));
    let hasNewCalendars = false;

    for (const account of accounts) {
      const pollable = pollableCalendarIds(account);
      const existing = this.pollers.get(account.id);
      if (existing) {
        if (pollable.length && existing.setCalendarIds(pollable)) {
          hasNewCalendars = true;
        }
      } else {
        this.pollers.set(
          account.id,
          new CalendarPoller({
            id: `google:${account.id}`,
            accountId: account.id,
            partition: account.partition,
            calendarIds: pollable,
            accountEmail: resolvePrimaryEmail(account),
          }),
        );
        if (pollable.length) {
          hasNewCalendars = true;
        }
      }

      if (account.gaiaId) {
        const existingTasks = this.tasksPollers.get(account.id);
        if (existingTasks) {
          if (existingTasks.currentGaiaId !== account.gaiaId) {
            existingTasks.updateGaiaId(account.gaiaId);
          }
          if (account.apiKey && existingTasks.currentApiKey !== account.apiKey) {
            existingTasks.updateApiKey(account.apiKey);
          }
        } else {
          this.tasksPollers.set(
            account.id,
            new TasksPoller({
              id: `tasks:${account.id}`,
              accountId: account.id,
              partition: account.partition,
              gaiaId: account.gaiaId,
              apiKey: account.apiKey,
            }),
          );
        }
      }
    }

    let removed = false;
    for (const [id, poller] of [...this.pollers]) {
      if (live.has(id)) continue;
      this.pollers.delete(id);
      this.tasksPollers.delete(id);
      this.invites.forget(poller.id);
      this.withdrawInviteBanners(
        this.deliveredInvites.filter((key) => key.startsWith(`${poller.id}|`)),
      );
      this.scheduler.forget(poller.id);
      removed = true;
    }

    // An account that has gone takes its events with it. They are still in the cache
    // from its last poll and reloaded from `event-cache.json` at launch, so leaving them
    // draws a diary for an account nobody has configured: a second copy of every calendar
    // it shared with the account that replaced it, in the fallback colour, and out of reach
    // of the popover's filter because that filter names the account that still exists.
    let dropped = false;
    if (live.size > 0) {
      if (this.cache.retainAccounts(live)) {
        dropped = true;
        removed = true;
      }
      // Nothing keyed by the account may outlive it either: the "already reported stale"
      // flag would suppress the first report if the id came back, and a completion the app
      // is still holding would outlive the account it belongs to.
      for (const accountId of [...this.staleReported]) {
        if (!live.has(accountId)) this.staleReported.delete(accountId);
      }
      // A held action names its account and is replayed until it settles, so one left on a
      // removed account would keep being retried against a view that is gone.
      for (const [key, item] of [...this.heldActions]) {
        if (!live.has(item.accountId)) this.heldActions.delete(key);
      }
      // The persisted suppression list is keyed `google:<accountId>|…` and `tasks:<accountId>|…`;
      // entries for a gone account are never matched again and would otherwise be written back for ever.
      let invalidKeys = 0;
      const filterKey = (key: string): boolean => {
        const sep = key.indexOf('|');
        if (sep < 0) return true;
        const source = key.slice(0, sep);
        if (source.startsWith('google:')) {
          const id = parseAccountId(source.slice('google:'.length));
          if (!id) invalidKeys += 1;
          return id !== undefined && live.has(id);
        }
        if (source.startsWith('tasks:')) {
          const id = parseAccountId(source.slice('tasks:'.length));
          if (!id) invalidKeys += 1;
          return id !== undefined && live.has(id);
        }
        return true;
      };
      const notified = this.notified.filter(filterKey);
      if (notified.length !== this.notified.length) {
        this.notified = notified;
        dropped = true;
      }
      const arrivals = this.arrivals.filter(filterKey);
      if (invalidKeys > 0) {
        log.warn(
          `Dropped ${invalidKeys} persisted notification entry/entries with no valid account id`,
        );
      }
      if (arrivals.length !== this.arrivals.length) {
        this.arrivals = arrivals;
        dropped = true;
      }
    }

    if (hasNewCalendars) {
      this.pollNow();
    }
    if (dropped) {
      this.cache.persistEventCache();
      this.persistState();
      this.onEventsUpdated?.(this.getEvents());
    }
    if (removed) this.publishPending();
  }

  /**
   * Drops everything this service holds for an account that is being removed.
   *
   * `syncPollers` sweeps accounts that are no longer configured, but only once they are
   * gone from the accounts list and only while another account remains. An account being
   * removed has not gone yet, so the purge is asked for by name, before the record is
   * dropped — otherwise its events are still cached for the rest of the session and come
   * back from `event-cache.json` on the next launch, drawing a diary whose filter row no
   * longer exists. Its alert keys go the same way: a suppression key for an account nobody
   * has can never be matched again, and an arrival it is holding would keep a number on the
   * badge that the user cannot work off.
   *
   * Nothing is written back for the account: the partition and its cookies are the
   * accounts manager's to clear, and the pollers are `syncPollers`'.
   */
  public forgetAccount(accountId: AccountId): void {
    this.cache.forgetAccount(accountId);
    this.staleReported.delete(accountId);
    for (const [key, item] of [...this.heldActions]) {
      if (item.accountId === accountId) this.heldActions.delete(key);
    }

    // Both files are keyed `google:<accountId>|…` and `tasks:<accountId>|…`,
    // the same shape `syncPollers` reads.
    const googleSource = `google:${accountId}|`;
    const tasksSource = `tasks:${accountId}|`;
    this.notified = this.notified.filter(
      (key) => !key.startsWith(googleSource) && !key.startsWith(tasksSource),
    );
    this.arrivals = this.arrivals.filter(
      (key) => !key.startsWith(googleSource) && !key.startsWith(tasksSource),
    );

    // A banner for an invitation on the gone account has the problem the arrival has: no
    // later poll will report it settled, and a press on it acts as nobody.
    this.withdrawInviteBanners(this.deliveredInvites.filter((key) => key.startsWith(googleSource)));
    this.invites.forget(`google:${accountId}`);
    this.scheduler.forget(`google:${accountId}`);

    this.cache.persistEventCache();
    this.persistState();
    this.onEventsUpdated?.(this.getEvents());
    this.publishPending();
  }

  /**
   * Forgets an account that has been signed out or removed.
   * Alias for `forgetAccount` to match the suite's subsystem forget contract.
   */
  public forget(accountId: AccountId): void {
    this.forgetAccount(accountId);
  }

  /**
   * The range the recurring poll reads: the baseline window around today.
   *
   * Recomputed on every call rather than cached. Magical is a menu bar app people leave
   * running for weeks, and a window fixed at launch polls `d-90..d+365` relative to the
   * day the app started: a month in, the last month of the year ahead is never fetched
   * while three extra months of history nobody can see are fetched on every poll.
   *
   * It never widens. Paging the agenda to March is a request to see March once, not a
   * standing order to re-read it every five minutes for the rest of the session, and
   * history is the expensive half of a poll: one back-tap to 2019 would otherwise add
   * years of it to every tick.
   */
  private window(): { start: Date; end: Date } {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    start.setDate(start.getDate() - WINDOW_DAYS_PAST);
    const end = new Date();
    end.setHours(23, 59, 59, 999);
    end.setDate(end.getDate() + WINDOW_DAYS_AHEAD);
    return { start, end };
  }

  /** Reads the part of a range the baseline does not reach. */
  private isFetchingRange = false;
  private pendingRange: { start: Date; end: Date } | null = null;
  private activeFetchPromise: Promise<void> | null = null;
  /** The range a surface last asked to see, which later polls keep current. */
  private viewedRange: { start: Date; end: Date } | null = null;

  /** Reads the days the account view draws, given as calendar dates. */
  public async showRange(rangeStartISO: string, rangeEndISO: string): Promise<void> {
    const drawn = localDayRange(rangeStartISO, rangeEndISO);
    if (!drawn) return;
    await this.ensureRange(drawn.start, drawn.end);
  }

  public clearViewedRange(): void {
    this.viewedRange = null;
  }

  private refreshViewedRange(): void {
    if (!this.viewedRange) return;
    void this.ensureRange(this.viewedRange.start, this.viewedRange.end);
  }

  public async ensureRange(requestedStart: Date, requestedEnd: Date): Promise<void> {
    const startMs = requestedStart.getTime();
    const endMs = requestedEnd.getTime();
    // Reject anything outside the 1900–2100 span.
    if (
      Number.isNaN(startMs) ||
      Number.isNaN(endMs) ||
      startMs < -2208988800000 ||
      endMs > 4102444800000
    ) {
      return;
    }

    // Every surface comes through here, so this is the range a poll keeps current.
    this.viewedRange = { start: requestedStart, end: requestedEnd };

    const missing = this.missingRangesFor(requestedStart, requestedEnd);
    if (missing.size === 0) return;

    if (this.isFetchingRange) {
      this.pendingRange = { start: requestedStart, end: requestedEnd };
      await this.activeFetchPromise;
      return;
    }

    this.isFetchingRange = true;
    this.activeFetchPromise = (async () => {
      try {
        let currentMissing = missing;
        while (currentMissing.size > 0) {
          await this.fetchMissingRanges(currentMissing);

          if (this.pendingRange) {
            const next = this.pendingRange;
            this.pendingRange = null;
            currentMissing = this.missingRangesFor(next.start, next.end);
          } else {
            currentMissing = new Map();
          }
        }
      } finally {
        this.isFetchingRange = false;
        this.pendingRange = null;
        this.activeFetchPromise = null;
      }
    })();

    await this.activeFetchPromise;
  }

  private async fetchMissingRanges(
    missing: Map<AccountId, { start: Date; end: Date }[]>,
  ): Promise<void> {
    for (const [accountId, ranges] of missing) {
      const poller = this.pollers.get(accountId);
      if (!poller) continue;
      for (const range of ranges) {
        try {
          const expanded = expandRecurringEvents(await poller.events(range), range);
          await this.cache.syncTasksCompletion(
            accountId,
            expanded,
            range,
            this.tasksPollers.get(accountId),
          );
          const merged = this.cache.foldIntoCache(accountId, range, expanded);
          this.reportDuplicateMeetings(accountId, merged);
          this.cache.markRangeLoaded(accountId, range);
        } catch (err) {
          log.warn(
            `could not read ${range.start.toDateString()} to ${range.end.toDateString()} for ${accountId}:`,
            err,
          );
        }
      }
    }

    this.onEventsUpdated?.(this.getEvents());
  }

  /**
   * The parts of a requested range outside the baseline window, recomputed because
   * `window()` rolls with the calendar day. A range wider than the baseline yields a
   * piece at each end rather than one span that re-reads the baseline.
   */
  private beyondBaseline(start: Date, end: Date): TimeRange[] {
    const baseline = this.window();
    const pieces: TimeRange[] = [];
    // Stay a millisecond short of the baseline so a piece cannot evict the poll's cache.
    if (start < baseline.start) {
      pieces.push({ start, end: new Date(Math.min(end.getTime(), baseline.start.getTime() - 1)) });
    }
    if (end > baseline.end) {
      pieces.push({ start: new Date(Math.max(start.getTime(), baseline.end.getTime() + 1)), end });
    }
    return pieces;
  }

  /** The range pieces each account still has to read beyond the baseline. */
  private missingRangesFor(start: Date, end: Date): Map<AccountId, TimeRange[]> {
    return this.cache.missingRangesFor(this.pollers.keys(), this.beyondBaseline(start, end));
  }

  /** Warns once per meeting when the merged agenda names it twice, without title or id. */
  private reportDuplicateMeetings(accountId: AccountId, events: NormalizedCalendarEvent[]): void {
    for (const { key, events: group } of findDuplicateMeetings(events)) {
      const reportKey = `${accountId}\u0000${key}`;
      if (this.reportedDuplicates.has(reportKey)) continue;
      this.reportedDuplicates.add(reportKey);
      if (this.reportedDuplicates.size > 1000) {
        const oldest = this.reportedDuplicates.values().next().value;
        if (oldest !== undefined) this.reportedDuplicates.delete(oldest);
      }
      log.warn(duplicateMeetingWarning(accountId, group));
    }
  }

  private async pollAll(): Promise<void> {
    if (!this.cadence.beginPoll()) return;
    // Declared here rather than inside the `try`, so the `finally` can tell a round that read
    // something from one that failed outright.
    let anySucceeded = false;
    try {
      // The setting silences banners, not the poll: the menu bar, the Dock badge and the sidebar
      // all draw from this cache. An early return would also stop the loop until the next launch.
      const alertsEnabled = this.loadSettings().meetingAlertsEnabled;
      if (!alertsEnabled) log.info('Alerts are off; polling the window without arming any');
      this.lastPollAt = Date.now();
      this.lastPollStartedAt = Date.now();
      this.checkTimezoneShift();
      const range = this.window();
      for (const [accountId, poller] of this.pollers) {
        try {
          const rawEvents = await poller.events(range);
          anySucceeded = true;
          const expanded = expandRecurringEvents(rawEvents, range);
          await this.cache.syncTasksCompletion(
            accountId,
            expanded,
            range,
            this.tasksPollers.get(accountId),
          );
          const merged = this.cache.foldIntoCache(accountId, range, expanded);
          this.reportDuplicateMeetings(accountId, merged);
          this.cache.markRangeLoaded(accountId, range);

          const disabled = new Set(this.loadSettings().disabledAlertCalendarIds);
          const account = this.getAccounts().find((a) => a.id === accountId);
          const alertableMerged = merged.filter(
            (e) => !this.isCalendarAlertDisabled(e, account, disabled) && !e.isCompleted,
          );
          const alertableExpanded = expanded.filter(
            (e) => !this.isCalendarAlertDisabled(e, account, disabled) && !e.isCompleted,
          );

          // The two surfaces that answer to the setting. The cache is read either way, because
          // `meetingAlertsEnabled` silences banners rather than the calendar.
          if (alertsEnabled) this.scheduler.schedule(poller.id, alertableMerged);
          // Observed regardless, so what counts as an arrival stays truthful while banners are
          // off; only the dispatch is gated.
          const arrivals = this.invites.observe(poller.id, alertableExpanded);
          this.withdrawSettledInviteBanners(poller.id);
          if (alertsEnabled) {
            for (const invite of arrivals) {
              if (
                dispatchInvite({
                  key: invite.key,
                  accountId,
                  calendarIds: invite.event.calendarIds,
                  eventId: invite.event.id,
                  summary: invite.event.summary,
                  organizerEmail: invite.event.organizerEmail,
                  startTime: invite.event.startTime,
                  isAllDay: invite.event.isAllDay,
                  deepLink: buildEventLink(invite.event, accountId),
                })
              ) {
                this.rememberInviteBanner(invite.key);
              }
            }
          }
          this.staleReported.delete(accountId);
          this.reportHealth(accountId, 'ok', poller);
        } catch (err) {
          this.reportUnhealthy(accountId, poller, err);
        }
      }
      this.checkStaleness();
      // Only when something was read. A round in which every account failed has changed
      // nothing worth writing, and rewriting the file would cost a megabyte of disk per
      // failed poll for no new information.
      if (anySucceeded) {
        this.cache.pruneEventCache();
        this.cache.persistEventCache();
      }
      this.onEventsUpdated?.(this.getEvents());
      this.publishPending();
    } finally {
      // One healthy account is enough to keep full cadence; backing the whole loop off
      // because a second account is signed out would punish the account that still works.
      this.cadence.endPoll(anySucceeded || this.pollers.size === 0);
      this.cadence.scheduleNext();
      // Only after a round that read something. A round in which every account failed has nothing
      // to say about the month on screen, and asking again would turn a broken account into one
      // request per view change on top of the backoff the poll has already earned.
      if (anySucceeded) this.refreshViewedRange();
    }
  }

  /**
   * How many invitations are outstanding on each account, keyed by account id.
   *
   * Rides on each account in `tray.update` as `unreadCount`, which nothing in the popover
   * draws today: it filters by calendar rather than by account, so there is no per-account
   * label to put a number on.
   *
   * The whole pile rather than what arrived while you were away. This says how much is
   * waiting on an account, not how loudly to nag about it; `dockBadgeMode` stays a
   * property of the Dock badge.
   *
   * Read from `InviteWatcher` for the same reason every other surface is: it drops an
   * invitation the moment one is answered, rather than at the next poll, and it holds
   * what the poll actually returned rather than whatever the agenda has scrolled into
   * view. Counting the event cache again here is how the popover and the Dock came to
   * disagree.
   */
  public pendingByAccount(): Map<string, number> {
    const byAccount = new Map<string, number>();
    for (const invite of this.invites.pending()) {
      const accountId = invite.sourceId.replace(/^google:/, '');
      byAccount.set(accountId, (byAccount.get(accountId) ?? 0) + 1);
    }
    return byAccount;
  }

  /**
   * How many invitations have arrived on each account, keyed by account id.
   *
   * Feeds the dot on each segment of the toolbar's account switcher, which is the only
   * thing that says *where* something is waiting: the dropdown shows the active account
   * alone, and the Dock badge is one number for the app.
   */
  public newArrivalsByAccount(): Map<string, number> {
    const byAccount = new Map<string, number>();
    for (const [sourceId, count] of this.invites.arrivalsBySource()) {
      byAccount.set(sourceId.replace(/^google:/, ''), count);
    }
    return byAccount;
  }

  /** Fired when the arrivals change, so the switcher can redraw its dots. */
  public onInvitesChanged?: () => void;

  /**
   * Points the dropdown at a different account.
   *
   * Called whenever the active account changes, which is also when the toolbar redraws
   * its account switcher.
   */
  public setActiveAccount(accountId: AccountId | undefined): void {
    if (accountId === this.activeAccountId) return;
    this.activeAccountId = accountId;
    this.publishPending();
  }

  /**
   * Publishes the outstanding invitations, from the one place that knows them.
   *
   * The two surfaces deliberately show different slices. The Dock badge belongs to the
   * app, so it counts every account: it is the number you see with the window closed, and
   * it has to mean "this much is waiting for you" rather than "this much is waiting on
   * whichever account happens to be open". The dropdown sits in a window showing one
   * account, so it lists that account alone; offering to answer an invitation that is not
   * in the calendar behind it invites a reply in the wrong identity.
   *
   * Both are read from the same array on the same call, so neither can lag the other.
   * Every path that can change the pile ends here, so neither waits for the next poll.
   */
  private publishPending(): void {
    const pending = this.invites.pending();
    const totalUnreadCount = pending.filter((invite) =>
      this.invites.isNewArrival(invite.key),
    ).length;
    if (pending.length !== this.lastPendingInvites || totalUnreadCount !== this.lastUnreadInvites) {
      log.info(
        `${pending.length} invitation(s) awaiting a reply (${totalUnreadCount} unread arrival(s))`,
      );
      this.lastPendingInvites = pending.length;
      this.lastUnreadInvites = totalUnreadCount;
    }

    // Counted at publish time rather than dropped from the watcher. The watcher decides
    // what is new, and an invitation it never saw because a Focus was on would count as
    // new all over again when the Focus ended.
    const counted = pending.filter((invite) => !this.isSilencedByFocus(invite));
    updateDockBadge(
      this.badgeMode === 'newInvitations'
        ? counted.filter((invite) => this.invites.isNewArrival(invite.key)).length
        : counted.length,
    );

    const mine = this.activeAccountId ? `google:${this.activeAccountId}` : null;
    const accountInvites = pending.filter((invite) => !mine || invite.sourceId === mine);
    const accountUnreadCount = accountInvites.filter((invite) =>
      this.invites.isNewArrival(invite.key),
    ).length;
    const toolbarCount =
      this.badgeMode === 'newInvitations' ? accountUnreadCount : accountInvites.length;

    updateNativeToolbarInvites(
      accountInvites.map((invite) => ({
        key: invite.key,
        summary: truncateTitle(invite.event.summary || uiString('toolbar.invite.noTitle')),
        detail: formatInviteWhen(invite.event),
        // The same flag the badge counts, so what the dropdown draws in full colour and
        // what the badge says can never disagree; see `docs/magical/rsvp.md#toolbar-dropdown`.
        isNew: this.invites.isNewArrival(invite.key),
      })),
      toolbarCount,
    );
    this.onInvitesChanged?.();
  }

  /**
   * Surfaces a failed read rather than letting it look like an empty calendar.
   *
   * Invariant 7 of the poller spec: silence is not an acceptable failure state for the
   * component alerts are built on.
   */
  private reportUnhealthy(accountId: AccountId, poller: CalendarPoller, err: unknown): void {
    const health = classifyFailure(err);
    if (!this.staleReported.has(accountId)) {
      this.staleReported.add(accountId);
      log.warn(`${poller.id} is ${health}:`, err);
    }
    this.reportHealth(accountId, health, poller);
  }

  /**
   * Tells the surfaces how a source is doing, and when it last actually read.
   *
   * The two travel together because neither is much use alone. A surface given only
   * `offline` cannot say how old the agenda behind it is, and one given only a timestamp
   * cannot say whether the gap is a dead network or an expired session.
   */
  private reportHealth(accountId: AccountId, health: SourceHealth, poller: CalendarPoller): void {
    this.onHealthChanged?.(accountId, health, poller.lastSuccessfulReadAt);
  }

  /**
   * Catches the case a failed poll does not: a poller that stopped succeeding without
   * throwing on this particular tick.
   */
  private checkStaleness(): void {
    const now = Date.now();
    for (const [accountId, poller] of this.pollers) {
      const last = poller.lastSuccessfulReadAt?.getTime() ?? 0;
      if (now - last <= STALE_AFTER_MS) continue;
      if (this.staleReported.has(accountId)) continue;
      this.staleReported.add(accountId);
      this.reportHealth(accountId, 'stale', poller);
      log.warn(
        `google:${accountId} has not read successfully since ${last ? new Date(last).toISOString() : 'launch'}`,
      );
    }
  }

  private onAlertFired(alert: ScheduledAlert): boolean {
    const accountId = parseAccountId(alert.sourceId.replace(/^google:/, ''));
    if (!accountId) {
      log.warn('Dropping an alert with no valid account id');
      return false;
    }
    return dispatchAlert(alert, accountId, this.staleForMs(accountId));
  }

  /**
   * How long a source has gone without a successful read, once that is long enough to
   * cast doubt on what it cached. Undefined while it is reading normally.
   *
   * A source that has never read at launch counts as stale from launch rather than from
   * the epoch, so the first alert after a cold start offline does not claim the calendar
   * was last synced in 1970.
   */
  private staleForMs(accountId: AccountId): number | undefined {
    const poller = this.pollers.get(accountId);
    if (!poller) return undefined;
    const since = poller.lastSuccessfulReadAt?.getTime() ?? this.startedAt;
    const age = Date.now() - since;
    return age > STALE_AFTER_MS ? age : undefined;
  }

  private onAlertAction(action: {
    key: string;
    accountId: AccountId;
    eventId: string;
    deepLink: string;
    conferenceUrl?: string;
    action: string;
  }): void {
    // A press on the banner takes the banner back, so the same alert cannot be acted on twice.
    // Snooze posts a fresh banner under the same key when it comes due. An invitation's banner
    // goes when the answer lands instead, since an RSVP that failed has changed nothing.
    switch (action.action) {
      case 'join':
        this.scheduler.withdrawDelivered(action.key);
        if (action.conferenceUrl) void this.joinCall(action.conferenceUrl, action.accountId);
        break;

      case 'snooze':
        this.scheduler.withdrawDelivered(action.key);
        this.scheduler.snooze(action.key, 5);
        break;

      case 'rsvp:yes':
      case 'rsvp:maybe':
      case 'rsvp:no':
        void this.sendRsvp(action.key, action.action.split(':')[1] as RsvpResponse);
        break;

      case 'open':
      default:
        this.scheduler.withdrawDelivered(action.key);
        this.openDeepLink(action.deepLink);
        break;
    }
  }

  /**
   * Marks every invitation the dropdown is showing as read.
   *
   * Reaches only the active account, which is what the dropdown displays.
   */
  public handleInvitesReadAll(): void {
    const source = this.activeAccountId ? `google:${this.activeAccountId}` : undefined;
    log.info(`Marking all invitations read for ${source ?? 'all accounts'}`);
    this.invites.acknowledge(source);
    this.publishPending();
  }

  /**
   * Handles a choice made in the toolbar's invitations dropdown.
   *
   * The same `sendRsvp` the notification banners use, so an invitation answered from the
   * dropdown goes through the identical queue-while-editing and fall-back-to-opening
   * handling rather than a second, thinner copy of it.
   */
  public handleInviteAction(action: string, key: string): void {
    log.info(`Handling toolbar invite action: ${action}`);
    if (action === 'invite:read') {
      this.invites.markRead(key);
      this.publishPending();
      return;
    }

    if (action === 'invite:open') {
      const invite = this.invites.pending().find((p) => p.key === key);
      if (!invite) return;
      const accountId = parseAccountId(invite.sourceId.replace(/^google:/, ''));
      if (!accountId) {
        log.warn('Dropping an invitation action with no valid account id');
        return;
      }
      this.openDeepLink(buildEventLink(invite.event, accountId));
      return;
    }

    const response = action.split(':')[1];
    if (response === 'yes' || response === 'no' || response === 'maybe') {
      void this.sendRsvp(key, response);
    }
  }

  /** Answers an invitation named by its key, which is what a banner and the dropdown carry. */
  /**
   * Runs a link's action through whichever surface already owns it.
   *
   * A link carries an `eid` and nothing else, while the methods a banner and a popover
   * row use are keyed on what the app already knows: an outstanding invitation, or an
   * event in the cache. Resolving the `eid` back to one of those is what lets a link
   * take the same path rather than a parallel one that drifts from it.
   *
   * Falling through to the view driver covers the case that cannot be resolved -- an
   * event that was never polled, or an invitation already dropped from the pile -- so a
   * link still works, without a second copy of the bookkeeping.
   */
  private async actOnLinkedEvent(
    accountId: AccountId,
    eid: string,
    action: Exclude<EventLinkAction, 'reveal' | 'edit'>,
    at: Date | undefined,
  ): Promise<string> {
    log.info(
      `Acting on linked event: ${action} on ${accountId} (${decodeEid(eid)?.eventId ?? 'unresolved'})`,
    );
    // The eid's calendar half is the copy that raised the link; an attendee's copy of the
    // same event carries the organiser's, so the same event can arrive under two eids.
    // The event id is shared, so it is the fallback that finds the cached row either way.
    // Compared against the occurrence's own eid, not its web URL: an expanded occurrence
    // inherits the series' URL, which names a different occurrence.
    const cached = this.findEventByEid(accountId, eid);

    if (cached) {
      if (action === 'delete') {
        return (await this.deleteEvent(accountId, cached.id)) ? 'ok' : 'failed';
      }
      await this.answerRsvp(accountId, cached.id, action);
      return 'ok';
    }

    // Nothing cached under that `eid`: an event outside the polled window, or one whose
    // source has not been read yet. There is no bookkeeping to keep in step in that
    // case, so drive the view directly rather than refuse.
    if (!at) {
      log.warn(`Cannot act on linked event: no timestamp available to route on ${accountId}`);
      return 'failed';
    }
    if (action === 'delete') {
      // Not a task as far as anything here can tell: the kind is on the cached event,
      // and there isn't one. The chip is matched under either id regardless, so only
      // the editor fallback is offered where a task would not want it.
      return this.performDelete ? this.performDelete(accountId, eid, at, false) : 'failed';
    }
    return this.performRsvp(accountId, eid, action, at);
  }

  private async sendRsvp(key: string, response: RsvpResponse): Promise<void> {
    const invite = this.invites.pending().find((p) => p.key === key);
    if (!invite) {
      log.warn(`Cannot send RSVP: no pending invite found for key ${key}`);
      return;
    }
    await this.deliverRsvp(invite, response);
  }

  /**
   * Answers an invitation.
   *
   * Neither route Google offers is usable, so this drives Google's own controls in the
   * account's view; see `docs/magical/notifications.md#answering-an-invitation`. The press is held rather
   * than dropped when an editor is open, because a banner button that does nothing is
   * the same class of failure as an alert that never fires.
   *
   * Every surface that answers an invitation lands here, so the holding, the fallback and
   * the drop from the outstanding pile cannot be honoured on one surface and missed on
   * another.
   */
  private async deliverRsvp(invite: PendingInvite, response: RsvpResponse): Promise<void> {
    const { key } = invite;
    const eid = eventEid(invite.event);
    const accountId = parseAccountId(invite.sourceId.replace(/^google:/, ''));
    if (!accountId) {
      log.warn('Cannot drive RSVP: no resolvable account');
      return;
    }
    if (!eid) {
      // Without an eid there is no way to address the chip, so fall back to showing the
      // user the event rather than pretending the answer was sent.
      log.warn('Cannot drive RSVP: no resolvable event id; opening event link');
      this.openDeepLink(buildEventLink(invite.event, accountId));
      return;
    }

    const outcome = await this.performRsvp(accountId, eid, response, invite.event.startTime, {
      endTime: invite.event.endTime,
      timezone: invite.event.timezone,
    });

    if (outcome === 'busy') {
      // The user is mid-edit, and answering would navigate out from under them. Hold the
      // intent rather than swallowing the press: a banner button that does nothing is the
      // same class of failure as an alert that never fires.
      log.info(`Holding RSVP ${response} on ${accountId} until editor closes`);
      this.holdAction({ key, accountId, eid, intent: response, startTime: invite.event.startTime });
      return;
    }

    if (outcome === 'failed') {
      // Google's own UI is the only way to answer; if driving it failed, put the event
      // in front of the user rather than dropping the response silently.
      log.warn(`could not answer ${response}; opening the event`);
      this.openDeepLink(buildEventLink(invite.event, accountId));
      return;
    }

    log.info(`RSVP ${response} on ${accountId} succeeded; resolving pending invitation`);
    this.invites.resolve(key);
    this.withdrawInviteBanners([key]);
    this.publishPending();
  }

  /**
   * Holds an RSVP the user pressed while an editor was open, and retries until it lands.
   *
   * Expires rather than queueing indefinitely: an intent that has sat for a quarter of an
   * hour no longer reliably reflects what the user meant, and firing it then would be a
   * surprise rather than a convenience.
   */
  private holdAction(item: HeldAction): void {
    // Keeps the first timestamp, so a press retried every five seconds still expires
    // fifteen minutes after it was made rather than never.
    const existing = this.heldActions.get(item.key);
    this.heldActions.set(item.key, { ...item, queuedAt: existing?.queuedAt ?? Date.now() });
    if (this.heldTimer) return;
    this.heldTimer = setInterval(() => void this.drainHeldActions(), HELD_RETRY_MS);
  }

  /** Runs a held action against whichever handler its intent belongs to. */
  private async runHeldAction(item: HeldAction): Promise<RsvpOutcome> {
    if (item.intent === 'delete') {
      return (
        (await this.performDelete?.(
          item.accountId,
          item.eid,
          item.startTime,
          item.isTask ?? false,
        )) ?? 'failed'
      );
    }
    if (item.intent === 'complete') {
      return (
        (await this.performComplete?.(
          item.accountId,
          item.eid,
          item.startTime,
          item.completed ?? true,
        )) ?? 'failed'
      );
    }
    return this.performRsvp(item.accountId, item.eid, item.intent, item.startTime);
  }

  private async drainHeldActions(): Promise<void> {
    for (const [key, item] of [...this.heldActions]) {
      if (Date.now() - item.queuedAt > HELD_EXPIRY_MS) {
        this.heldActions.delete(key);
        log.warn(`gave up on a held ${item.intent}; still editing after 15 minutes`);
        // A held delete took the event out of the popover the moment it was pressed.
        // Giving up has to put it back, or it stays gone from a calendar that still
        // has it.
        if (item.intent === 'delete') void this.pollNow();
        continue;
      }

      const outcome = await this.runHeldAction(item);

      if (outcome === 'busy') continue;

      this.heldActions.delete(key);
      log.info(`held ${item.intent} on ${item.accountId} ran once the editor closed: ${outcome}`);

      if (item.intent === 'delete') {
        void this.pollNow();
      } else if (item.intent === 'complete') {
        if (outcome === 'ok') {
          if (item.eventId) {
            const event = this.findEvent(item.accountId, item.eventId);
            if (event) {
              this.cache.applyLocalCompletion(item.accountId, event, item.completed ?? true);
              this.cache.persistEventCache();
              this.onEventsUpdated?.(this.getEvents());
            }
          }
          void this.pollNow();
        }
      } else if (outcome === 'ok') {
        this.invites.resolve(key);
        this.withdrawInviteBanners([key]);
        this.publishPending();
      }
    }

    if (this.heldActions.size === 0 && this.heldTimer) {
      clearInterval(this.heldTimer);
      this.heldTimer = null;
    }
  }

  /**
   * Opens a conference URL, natively unless the user asked for the browser or has no
   * client installed.
   *
   * The single path both the banner and any later surface go through, so the preference
   * cannot end up honoured in one place and ignored in another.
   *
   * Asking macOS whether a client is installed is what keeps a Teams invitation from
   * reaching someone without Teams as a "no application is set to open the URL" dialog
   * and no meeting. The two ways of ending up in the browser stay separate, because a
   * user who turned the preference on is saying something different from a user who never
   * installed Zoom.
   */
  public async joinCall(conferenceUrl: string, accountId: AccountId): Promise<void> {
    // The account decides which Google session the call joins as, and the browser profile
    // falls back to whichever window is open, so a join without one is refused.
    const account = this.getAccounts().find((a) => a.id === accountId);
    if (!account) {
      log.warn(`Cannot join on account ${accountId || 'none'}: no such account`);
      this.reportAccountFailure(
        uiString('dialog.joinFailed.message'),
        uiString('dialog.joinFailed.detail'),
      );
      return;
    }
    log.info(`Joining on account ${account.id}`);
    await this.openExternalUrl(conferenceUrl, account);
  }

  /**
   * Opens an external URL (such as a Google Maps location link) using the user's configured
   * browser and the event account's Chrome/Chromium profile. The account is required for the
   * same reason as a join: without it the browser uses whichever profile is in front.
   */
  public async openExternalLink(url: string, accountId: AccountId): Promise<void> {
    const account = this.getAccounts().find((a) => a.id === accountId);
    if (!account) {
      log.warn(`Cannot open a link on account ${accountId || 'none'}: no such account`);
      this.reportAccountFailure(
        uiString('dialog.linkFailed.message'),
        uiString('dialog.linkFailed.detail'),
      );
      return;
    }
    await this.openExternalUrl(url, account);
  }

  /**
   * Routes a `magical://` link to the right account's view.
   *
   * Reveals the event in place where it can — routing the document and clicking the
   * chip, so the detail panel opens over whichever view the user works in. Loading a URL
   * is for a link naming only a day; it reloads the view, so it is never used to recover
   * from a reveal that did not work.
   */
  public openDeepLink(rawUrl: string): boolean {
    const target = parseEventLink(rawUrl);
    if (!target) {
      this.reportLinkFailure(rawUrl);
      return false;
    }

    // Before the lookup: the accounts come from the window this may build.
    this.ensureWindowForLink?.(target.accountId);

    const active = this.getAccounts().find((a) => a.id === this.activeAccountId);
    // An `eid` names the calendar's owner, so a link carrying no account still belongs to
    // one, and a `ctok` picks between accounts that hold it. Without either a
    // `googlecalendar://` link lands on whichever account is active. A link that names an
    // account is held to it: falling through would act in an account it did not name.
    const named = target.accountId
      ? findAccountByIdOrEmail(this.getAccounts(), target.accountId)
      : undefined;
    if (target.accountId && !named) {
      log.warn(`Deep link names account ${target.accountId}, which is not configured`);
      this.reportLinkFailure(rawUrl, target.eid);
      return false;
    }
    const owner = target.eid
      ? accountForEid(target.eid, this.getAccounts(), this.activeAccountId, target.ctok)
      : undefined;
    const account = named ?? owner ?? active;
    if (!account) {
      // No account to resolve against, which is a setup state; the link still named an event
      // and saying so is more use than calling it a link that names nothing.
      this.reportLinkFailure(rawUrl, target.eid);
      return false;
    }
    log.info(`Deep link ${target.action} on ${account.id}`);
    if (target.popoutRecognised === false) {
      log.warn('Ignoring an unknown popout value on a magical:// event link');
    }

    if (target.action === 'edit' && target.eid) {
      if (target.popout) {
        const opened = this.editEventInWindow?.(account.id, target.eid) ?? false;
        if (!opened) {
          this.reportLinkFailure(rawUrl, target.eid);
          return false;
        }
        log.info(`Deep link edit on ${account.id}: opened in a window`);
        return true;
      }

      const index = this.getAccounts().indexOf(account);
      this.navigateAccount(account.id, resolveToEventEditUrl(target.eid, index >= 0 ? index : 0));
      log.info(`Deep link edit on ${account.id}: opened in the account's view`);
      return true;
    }

    // Answering and deleting go through the same methods a banner button and a popover
    // row use, rather than calling the view driver underneath them. Those methods carry
    // the parts that are easy to lose: an invitation is dropped from the outstanding
    // pile once answered and held rather than dropped when an editor is open, and a
    // deleted event leaves the popover immediately instead of after the next poll.
    if (target.action !== 'reveal' && target.action !== 'edit' && target.eid) {
      const { eid, action } = target;
      void this.actOnLinkedEvent(account.id, eid, action, target.date).then((outcome) => {
        if (outcome === 'failed') {
          this.reportLinkFailure(rawUrl, eid);
          return;
        }
        log.info(`Deep link ${action} on ${account.id}: ${outcome}`);
      });
      return true;
    }

    // A link with no `at` names the event but not where it sits, which is what routing
    // to it needs. The cache usually knows, and asking it is what keeps such a link
    // working rather than dropping the user on today.
    const at =
      target.date ??
      (target.eid ? this.findEventByEid(account.id, target.eid)?.startTime : undefined);

    if (this.revealEvent && target.eid && at) {
      const { eid } = target;
      void this.revealEvent(account.id, eid, at).then((outcome) => {
        if (outcome === 'revealed') return;

        // The view was mid-edit, so the event opened in a window of its own. Nothing was
        // dropped and the draft is untouched, which is what the press asked for.
        if (outcome === 'popped') {
          log.info(`Deep link opened ${account.id} in a window; the view was mid-edit`);
          return;
        }

        if (outcome === 'routed') {
          this.reportLinkFailure(rawUrl, eid);
          return;
        }

        // No fallback navigation: the only URL naming an event is the edit form.
        this.reportLinkFailure(rawUrl, eid);
      });
      return true;
    }

    // A link that names an event, and whose event is nowhere the app can find it, is not a
    // request to look at a day. Opening today's calendar instead answers a question nobody
    // asked, and it is indistinguishable from the link having worked; so it fails the way a
    // `magimail://thread` naming an unknown thread fails, by saying so and doing nothing.
    //
    // A day that is known but could not be revealed is a different case and keeps its
    // fallback: a background delete that failed routes here with an `at`, and landing the
    // user on the day is how they find the event that is still there.
    if (target.eid && !at) {
      this.reportLinkFailure(rawUrl, target.eid);
      return false;
    }

    log.info(`Deep link names no event on ${account.id}; opening the day`);
    const index = this.getAccounts().indexOf(account);
    this.navigateAccount(account.id, resolveToCalendarUrl(target, index >= 0 ? index : 0));
    return true;
  }

  /**
   * Says a link failed, at the tier the rule picks.
   *
   * One method rather than a warn or a dialog at each return, so a new failure is a call to
   * this rather than another chance to pick a different tier.
   */
  private reportLinkFailure(rawUrl: string, eid?: string): void {
    // The event id, never the whole `eid`: its second half is the calendar id, which on a
    // primary calendar is the account's address, and this line is written to disk.
    const named = eid && isWellFormedEid(eid) ? decodeEid(eid)?.eventId : undefined;
    // An `eid` that is not one Google could have produced names no event, so there is nothing
    // to tell the user: a name that exists and did not open is the failure worth interrupting
    // for.
    const failure = named ? 'namedTargetFailed' : 'unusable';
    log.warn(
      named
        ? `Deep link could not open event ${named}: ${redactUrl(rawUrl)}`
        : `Ignoring a magical:// link that names nothing: ${redactUrl(rawUrl)}`,
    );
    if (deepLinkFailureReport(failure) !== 'dialog') return;
    void showDeepLinkFailureDialog(
      this.failureDialogWindow?.() ?? null,
      DEEP_LINK_FAILURE_KEYS,
      named ?? rawUrl,
      uiString,
    );
  }

  /** Says an action did nothing, rather than opening it in whatever session the browser has in front. */
  private reportAccountFailure(message: string, detail: string): void {
    const parent = this.failureDialogWindow?.() ?? null;
    const options = {
      type: 'warning' as const,
      message,
      detail,
      buttons: [uiString('dialog.ok')],
      defaultId: 0,
      noLink: true,
    };
    void (parent && !parent.isDestroyed()
      ? dialog.showMessageBox(parent, options)
      : dialog.showMessageBox(options));
  }

  // MARK: - Already-notified persistence

  private statePath(): string {
    const userData =
      typeof app?.getPath === 'function' ? app.getPath('userData') : '/tmp/magical-alerts';
    return path.join(userData, 'alert-state.json');
  }

  /**
   * Alerts already posted, so a restart does not replay the morning's meetings.
   *
   * Exactly the mistake Magimail made twice with its unread badge, and the one an alert
   * engine cannot get away with: a banner for a meeting that finished an hour ago is not
   * a stale count, it is a false alarm.
   */
  private loadState(): PersistedState & { pruned?: boolean } {
    try {
      const parsed = readSecretFile<Partial<PersistedState>>(this.statePath()) ?? {};
      const live = new Set(this.getAccounts().map((a) => a.id));
      let invalidKeys = 0;
      const sourceIsLive = (source: string): boolean => {
        if (source.startsWith('google:')) {
          const id = parseAccountId(source.slice('google:'.length));
          if (!id) invalidKeys += 1;
          return id !== undefined && live.has(id);
        }
        if (source.startsWith('tasks:')) {
          const id = parseAccountId(source.slice('tasks:'.length));
          if (!id) invalidKeys += 1;
          return id !== undefined && live.has(id);
        }
        return true;
      };
      const filterKey = (key: string): boolean => {
        const sep = key.indexOf('|');
        return sep < 0 || sourceIsLive(key.slice(0, sep));
      };
      const rawNotified = Array.isArray(parsed.notified) ? parsed.notified : [];
      const rawArrivals = Array.isArray(parsed.activeArrivals) ? parsed.activeArrivals : [];
      const rawDeliveredAlerts = Array.isArray(parsed.deliveredAlerts)
        ? parsed.deliveredAlerts
        : [];
      const rawDeliveredInvites = Array.isArray(parsed.deliveredInvites)
        ? parsed.deliveredInvites
        : [];
      const notified = rawNotified.filter(filterKey);
      const activeArrivals = rawArrivals.filter(filterKey);
      const deliveredAlerts = rawDeliveredAlerts.filter(
        (entry) => isDeliveredAlert(entry) && sourceIsLive(entry.sourceId),
      );
      const deliveredInvites = rawDeliveredInvites.filter(filterKey);
      if (invalidKeys > 0) {
        log.warn(
          `Dropped ${invalidKeys} persisted alert/arrival entry/entries with no valid account id`,
        );
      }
      const pruned =
        notified.length !== rawNotified.length ||
        activeArrivals.length !== rawArrivals.length ||
        deliveredAlerts.length !== rawDeliveredAlerts.length ||
        deliveredInvites.length !== rawDeliveredInvites.length;
      if (pruned) {
        log.info('Pruned unconfigured account alerts, arrivals and banners from startup state');
      }
      return {
        notified,
        activeArrivals,
        deliveredAlerts,
        deliveredInvites,
        pruned,
      };
    } catch (err) {
      // Discarded rather than nursed back: an empty record risks repeating one banner,
      // and the next alert to fire rewrites the file.
      log.warn('could not read the alert record; starting from an empty one:', err);
      return { notified: [], activeArrivals: [], pruned: false };
    }
  }

  private rememberNotified(key: string): void {
    this.notified.push(key);
    if (this.notified.length > MAX_REMEMBERED_ALERTS) {
      this.notified = this.notified.slice(-MAX_REMEMBERED_ALERTS);
    }
    this.persistState();
  }

  private rememberArrivals(keys: string[]): void {
    this.arrivals = keys;
    this.persistState();
  }

  /** Keeps the persisted delivered alerts in step with the scheduler's own record. */
  private rememberDeliveredAlerts(delivered: readonly DeliveredAlert[]): void {
    this.deliveredAlerts = [...delivered];
    this.persistState();
  }

  /**
   * Records an invitation banner as delivered, so it can be taken back.
   *
   * Only the key is kept: whether the banner is still current is whether the invitation is
   * still pending, which the watcher already answers.
   */
  private rememberInviteBanner(key: string): void {
    if (this.deliveredInvites.includes(key)) return;
    this.deliveredInvites = [...this.deliveredInvites, key].slice(-MAX_DELIVERED_INVITES);
    this.persistState();
  }

  /**
   * Takes back invitation banners and stops tracking them.
   *
   * Withdrawal is by the id each banner was posted with, so this reaches one delivered before
   * a restart as well as one on screen now.
   */
  private withdrawInviteBanners(keys: readonly string[]): void {
    if (keys.length === 0) return;
    const tracked = new Set(this.deliveredInvites);
    const delivered = keys.filter((key) => tracked.has(key));
    if (delivered.length === 0) return;
    for (const key of delivered) log.info(`Withdrawing invitation banner ${key}`);
    withdrawNotifications(delivered);
    const gone = new Set(delivered);
    this.deliveredInvites = this.deliveredInvites.filter((key) => !gone.has(key));
    this.persistState();
  }

  /**
   * Takes back the banners of invitations that are no longer awaiting a reply.
   *
   * An answer given in Google, or on a phone, never reaches this app: the next poll is the
   * first it hears of it, and the watcher's pending pile is where that shows. A banner still
   * offering three answers to a closed question is worse than no banner.
   */
  private withdrawSettledInviteBanners(sourceId: string): void {
    const pending = new Set(this.invites.pending().map((invite) => invite.key));
    this.withdrawInviteBanners(
      this.deliveredInvites.filter((key) => key.startsWith(`${sourceId}|`) && !pending.has(key)),
    );
  }

  private persistState(): void {
    try {
      fs.mkdirSync(path.dirname(this.statePath()), { recursive: true });
      writeSecretFile(this.statePath(), {
        notified: this.notified,
        activeArrivals: this.arrivals,
        deliveredAlerts: this.deliveredAlerts,
        deliveredInvites: this.deliveredInvites,
      } satisfies PersistedState);
    } catch (err) {
      // Losing the record means a restart could repeat one banner; losing the alert
      // would be worse, so this never throws upward.
      log.warn('could not persist alert state:', err);
    }
  }
}

export { toNativeMeetingUrl } from './links.js';

export type { NormalizedCalendarEvent };
