import { app, type BaseWindow } from 'electron';
import { isDemoMode, parseAccountId, type AccountId } from '@magic-apps/core';
import { createLogger } from '@magic-apps/core/logger';
import type { CalendarAccount } from './accounts.js';
import type { AccountsManager } from './accounts-manager.js';
import type { SourceHealth } from './calendar-poller.js';
import type { EventsByAccount } from './calendar-cache.js';
import type { CalendarService } from './calendar-service.js';
import { RESPONSE_DECLINED } from './calendar-decoder.js';
import { buildEventLink, extractEid } from './event-links.js';
import type { RsvpResponse } from './invite-watcher.js';
import type { CalendarRef, MagicalSettings } from './settings-store.js';
import { hideTray, pushTray, showTray } from './native-addon.js';
import type { WidgetCache, WidgetCacheInput } from './widget-cache.js';
import { getSilencedCalendars, isFocusFilterActive } from './focus-filter-manager.js';

const log = createLogger('MenuBar');

/** Parses an account id from a tray payload and warns when a required one is unusable. */
function trayAccountId(
  params: Record<string, unknown>,
  method: string,
  required = true,
): AccountId | undefined {
  const raw = params.accountId;
  const accountId = parseAccountId(raw);
  if (accountId) return accountId;
  if (required || (raw !== undefined && raw !== null)) {
    log.warn(
      `Dropping ${method}: ${raw === undefined || raw === null ? 'no account id' : 'invalid account id'}`,
    );
  }
  return undefined;
}

import { canonicaliseCalendarId } from './calendars.js';
import { buildTrayPayload } from './tray-payload.js';

/** Reads and writes the settings, injected so the manager never reaches for the file itself. */
export interface MenuBarSettings {
  loadSettings: () => MagicalSettings;
  saveSetting: <K extends keyof MagicalSettings>(key: K, value: MagicalSettings[K]) => void;
}

/** Builds and writes the widget snapshot, and reloads the timelines when it changes. */
export interface MenuBarWidgetCache {
  buildWidgetCache: (input: WidgetCacheInput) => WidgetCache;
  writeWidgetCache: (cache: WidgetCache, resolveGroupContainer?: () => string | null) => boolean;
  reloadNativeWidgets: () => void;
  appGroupContainerPath: () => string | null;
}

export class MenuBarManager {
  private trayCreated = false;
  private cachedAccounts: CalendarAccount[] = [];
  private cachedEvents: EventsByAccount = new Map();
  private health = new Map<AccountId, SourceHealth>();
  /** When each source last read successfully, for the popover's "last synced" line. */
  private lastSyncedAt = new Map<AccountId, number>();
  private visibleRangeStartMs: number | null = null;
  private visibleRangeEndMs: number | null = null;
  private lastPayloadJson: string | null = null;
  /**
   * The popover's own events, handed to the addon once.
   *
   * The item lives in this process, so a click, an RSVP or a request for a wider range
   * arrives as a call back into here.
   */
  private readonly handleTrayEvent = (method: string, params: Record<string, unknown>): void => {
    this.handleEvent(method, params);
  };

  public onHiddenCalendarsChanged?: (hidden: CalendarRef[]) => void;
  /**
   * Fired when the popover's completed-task toggle changes.
   *
   * The sidebar filters completed tasks too, from its own copy of the setting, so saving
   * it here without telling the other surface leaves the two panes disagreeing until
   * something unrelated pushes.
   */
  public onShowCompletedTasksChanged?: () => void;
  /**
   * Fired when the popover's declined-event toggle changes.
   *
   * The sidebar filters declined events too, from its own copy of the setting, so saving
   * it here without telling the other surface leaves the two panes disagreeing until
   * something unrelated pushes.
   */
  public onShowDeclinedEventsChanged?: () => void;

  constructor(
    private getMainWindow: () => BaseWindow | null,
    private getAccountsManager: () => AccountsManager | null,
    private getCalendarService: () => CalendarService | null,
    private settingsStore: MenuBarSettings,
    private widgetCache: MenuBarWidgetCache,
    private onNewEvent: (accountId?: AccountId) => void,
    private onOpenSettings: () => void,
    private onOpenApp?: (accountId?: AccountId) => void,
    private onSearch?: (query: string, accountId?: AccountId) => void,
    private onPopOutEvent?: (accountId: AccountId, eid: string) => void,
  ) {}

  public createTray(): void {
    if (this.trayCreated) return;

    if (!showTray(this.handleTrayEvent)) {
      // Every later `pushUpdate` returns early too, so the status item stays absent
      // rather than empty; without this the only symptom is nothing in the menu bar.
      log.warn('The native addon is not loaded; the status item cannot be shown');
      return;
    }

    log.info('Adding the status item');
    this.trayCreated = true;
    this.lastPayloadJson = null;
    this.pushUpdate();
  }

  public destroyTray(): void {
    if (!this.trayCreated) return;
    this.trayCreated = false;
    this.lastPayloadJson = null;

    log.info('Removing the status item');
    hideTray();
  }

  public updateAccounts(accounts: CalendarAccount[]): void {
    this.cachedAccounts = accounts;
    // A removed account's last reading would otherwise sit in the map forever, and one
    // signed-out account that is no longer there is enough to hold the popover offline.
    const present = new Set(accounts.map((a) => a.id));
    for (const id of this.health.keys()) {
      if (!present.has(id)) this.health.delete(id);
    }
    for (const id of this.lastSyncedAt.keys()) {
      if (!present.has(id)) this.lastSyncedAt.delete(id);
    }
    this.pushUpdate();
  }

  public updateEvents(eventsByAccount: EventsByAccount): void {
    this.cachedEvents = eventsByAccount;
    this.pushUpdate();
  }

  /**
   * Records how an account's last read went, which is what both popover banners draw from.
   *
   * `CalendarService` reports per account and the popover's offline banner is one flag for
   * the app, so the two have to be reconciled. Offline means every account is failing to
   * read: while one account still reads, its agenda is live, and a band across the whole
   * popover saying the network is gone would be false for the half the user is looking at.
   * A signed-out account is not offline either; that is the sign-in banner's job, and it
   * names the account, which the offline banner cannot.
   *
   * Pushes only on a change. Every account reports `ok` on every successful poll, and the
   * poll already ends in a `tray.update` of its own.
   */
  public setAccountHealth(
    accountId: AccountId,
    health: SourceHealth,
    lastSuccessfulReadAt?: Date | null,
  ): void {
    const at = lastSuccessfulReadAt?.getTime();
    // Recorded even when the health is unchanged, so a run of successful polls keeps the
    // timestamp current without pushing an update nothing would redraw.
    if (at !== undefined) this.lastSyncedAt.set(accountId, at);

    if (this.health.get(accountId) === health) return;
    this.health.set(accountId, health);
    this.pushUpdate();
  }

  /**
   * Sends only the filter, not the event list.
   *
   * A checkbox is watched live, and serialising every event to carry a filter toggle is
   * slow enough that the other pane lags a beat. `TrayModel.update` applies whichever
   * keys are present, so this is a complete
   * update for the fields it carries. The full payload still follows so the widget cache
   * and anything else the event list feeds are brought up to date.
   */
  public pushFilterUpdate(): void {
    if (!this.trayCreated) return;

    const settings = this.settingsStore.loadSettings();
    pushTray({
      hiddenCalendars: (settings.hiddenCalendars ?? []).map((c) => ({
        accountId: c.accountId,
        calendarId: canonicaliseCalendarId(c.calendarId),
      })),
      hiddenCalendarsRevision: settings.hiddenCalendarsRevision ?? 0,
      showCompletedTasks: Boolean(settings.showCompletedTasks),
      showDeclinedEvents: Boolean(settings.showDeclinedEvents),
    });
  }

  public pushUpdate(): void {
    if (!this.trayCreated) return;

    const settings = this.settingsStore.loadSettings();
    const payload = buildTrayPayload({
      accounts: this.cachedAccounts,
      events: this.cachedEvents,
      health: this.health,
      lastSyncedAt: this.lastSyncedAt,
      visibleRangeStartMs: this.visibleRangeStartMs,
      visibleRangeEndMs: this.visibleRangeEndMs,
      now: Date.now(),
      // One pile, one counter. `CalendarService` owns what is outstanding, so the
      // popover, the Dock badge, the toolbar dropdown and the switcher's dots cannot
      // drift apart.
      pendingByAccount: this.getCalendarService()?.pendingByAccount() ?? new Map(),
      getActiveAccountId: () => this.getAccountsManager()?.getActiveAccountId?.(),
      settings,
    });

    const isFocusActive = isFocusFilterActive();
    const silencedCalendars = isFocusActive
      ? getSilencedCalendars(payload.calendars, this.cachedAccounts)
      : [];

    // The popover draws the agenda in Swift and cannot read the filter, so the resolved set
    // rides along rather than the raw filter: one resolution, shared with the widget snapshot
    // below, and no second copy of the predicate to keep in step.
    const tray = { ...payload, isFocusActive, silencedCalendars };
    const payloadJson = JSON.stringify(tray);
    if (payloadJson !== this.lastPayloadJson) {
      this.lastPayloadJson = payloadJson;
      pushTray(tray);
    }

    this.refreshWidgets({
      events: payload.events,
      calendars: payload.calendars,
      accounts: payload.accounts,
      hiddenCalendars: payload.hiddenCalendars,
      activeAccountId: payload.activeAccountId,
      isFocusActive,
      silencedCalendars,
    });
  }

  /**
   * Re-evaluates the widget cache against the active Focus filter and pushes an update.
   */
  public applyFocusFilter(): void {
    this.pushUpdate();
  }

  /**
   * Hand the same events to the widget extension, which cannot be sent to.
   *
   * Unfiltered by calendar, unlike the popover's copy. Each widget holds its own choice
   * of calendars in its configuration, which only the extension can read, so the snapshot
   * carries every event, the calendars to choose from and the popover's filter for a
   * widget that has never been configured. Finished tasks are dropped when the global
   * toggle is off.
   *
   * Timelines reload only when the snapshot actually changed. The poller runs
   * every five minutes on mains whether or not the diary moved, and WidgetKit
   * throttles an extension that asks for reloads it did not need.
   */
  private refreshWidgets(input: Omit<WidgetCacheInput, 'now'>): void {
    // A demo must not overwrite the cache the real install's widgets read. The App Group is
    // shared whatever profile is in use, and this snapshot is an invented diary.
    if (isDemoMode()) return;

    const settings = this.settingsStore.loadSettings();
    const events = input.events.filter((event) => {
      if (!settings.showCompletedTasks && event.isCompleted) return false;
      if (!settings.showDeclinedEvents && event.myResponseStatus === RESPONSE_DECLINED)
        return false;
      return true;
    });
    const cache = this.widgetCache.buildWidgetCache({ ...input, events, now: Date.now() });

    if (this.widgetCache.writeWidgetCache(cache, this.widgetCache.appGroupContainerPath)) {
      this.widgetCache.reloadNativeWidgets();
    }
  }

  public handleEvent(method: string, params: Record<string, unknown>): boolean {
    switch (method) {
      case 'tray.openApp': {
        const win = this.getMainWindow();
        if (win) {
          win.show();
          win.focus();
        } else {
          this.onOpenApp?.();
        }
        return true;
      }

      case 'tray.openQuickAdd': {
        const accountId = trayAccountId(params, 'tray.openQuickAdd', false);
        this.onNewEvent(accountId);
        return true;
      }

      case 'tray.openSettings': {
        this.onOpenSettings();
        return true;
      }

      case 'tray.quit': {
        app.quit();
        return true;
      }

      // Opened through `CalendarService.joinCall`, not by rewriting the URL here. That is
      // where `alwaysJoinInBrowser` is read, and every surface has to go through it or the
      // preference works on a banner and nowhere else.
      case 'tray.joinCall': {
        const url = typeof params.url === 'string' ? params.url : '';
        const accountId = parseAccountId(params.accountId);
        const service = this.getCalendarService();
        if (!accountId) {
          log.warn(`Ignoring a join for ${url.split(':')[0] || 'no scheme'} with no account`);
          return true;
        }
        if (url && service) {
          // The scheme and the account, never the URL: a meeting link is a credential to
          // anyone holding it, and this file is written to disk.
          log.info(`Joining a call via ${url.split(':')[0]}: account=${accountId}`);
          void service.joinCall(url, accountId);
        }
        return true;
      }

      case 'tray.openUrl': {
        const url = typeof params.url === 'string' ? params.url : '';
        const accountId = trayAccountId(params, 'tray.openUrl');
        const service = this.getCalendarService();
        if (url && accountId && /^https?:\/\//i.test(url) && service) {
          void service.openExternalLink(url, accountId);
        }
        return true;
      }

      // Handed to the same `openDeepLink` a meeting banner goes through, so both surfaces
      // share one set of measured fallbacks: route the document rather than load it, keep
      // the user's view mode, refuse to move out from under an open editor, and open the
      // event's own panel. `openDeepLink` also picks the link form, so an event with no
      // resolvable `eid` still opens the right day.
      case 'tray.focusEvent': {
        const accountId = trayAccountId(params, 'tray.focusEvent');
        const eventId = typeof params.eventId === 'string' ? params.eventId : '';
        const service = this.getCalendarService();
        const event = accountId ? service?.findEvent(accountId, eventId) : undefined;

        if (service && accountId && event) {
          log.info(`Revealing ${eventId} in ${accountId}`);
          service.openDeepLink(buildEventLink(event, accountId));
        } else if (accountId) {
          // Nothing cached to name, so there is no event to reveal. Showing the account is
          // still closer to the ask than doing nothing, and with no window the only way to
          // show it is to build one.
          log.warn(`No cached event ${eventId} on ${accountId}; showing the account instead`);
          const manager = this.getAccountsManager();
          if (!manager) {
            this.onOpenApp?.(accountId);
            return true;
          }
          manager.switchAccount(accountId);
        }

        // `show()` and `focus()` raise the window within Magical; they do not take focus
        // from whichever app has it. Clicking a menu bar popover means another app always
        // does, so the app itself has to be brought forward too.
        const win = this.getMainWindow();
        if (win) {
          app.focus({ steal: true });
          win.show();
          win.focus();
        }
        return true;
      }

      case 'tray.popOutEvent': {
        const accountId = trayAccountId(params, 'tray.popOutEvent');
        const eventId = typeof params.eventId === 'string' ? params.eventId : '';
        const service = this.getCalendarService();
        const event = accountId ? service?.findEvent(accountId, eventId) : undefined;
        if (accountId && event) {
          log.info(`Popping ${eventId} out from ${accountId}`);
          const eid = extractEid(event) ?? event.chipEid ?? event.id;
          const manager = this.getAccountsManager();
          if (manager) {
            manager.editEventInWindow(accountId, eid);
          } else {
            // The editor runs through a manager, so build a background window for one when
            // the last window has closed. The editor window is what the user sees.
            this.onPopOutEvent?.(accountId, eid);
          }
        }
        return true;
      }

      case 'tray.deleteEvent': {
        const accountId = trayAccountId(params, 'tray.deleteEvent');
        const eventId = typeof params.eventId === 'string' ? params.eventId : '';
        const service = this.getCalendarService();
        if (service && accountId && eventId) {
          log.info(`Deleting ${eventId} from ${accountId}`);
          void service.deleteEvent(accountId, eventId);
        }
        return true;
      }

      case 'tray.setTaskCompleted': {
        const accountId = trayAccountId(params, 'tray.setTaskCompleted');
        const eventId = typeof params.eventId === 'string' ? params.eventId : '';
        // Absent means complete, so an older payload that only ever ticked tasks off
        // still does that rather than reopening them.
        const completed = typeof params.completed === 'boolean' ? params.completed : true;
        const service = this.getCalendarService();
        if (service && accountId && eventId) {
          log.info(`Marking ${eventId} on ${accountId} ${completed ? 'complete' : 'open'}`);
          void service.setTaskCompleted(accountId, eventId, completed);
        }
        return true;
      }

      case 'tray.rsvp': {
        const accountId = trayAccountId(params, 'tray.rsvp');
        const eventId = typeof params.eventId === 'string' ? params.eventId : '';
        // The answer arrives as the word, not a code. It used to be a number, and the
        // numbering collided with the `myResponseStatus` codes the poller reports — `2` is
        // tentative there and meant declined here — so the popover's Maybe button declined
        // the meeting. Nothing downstream is numeric: this ends at a click on Google's own
        // Yes, No or Maybe button, so there was never anything for a code to carry.
        const raw = params.response;
        const responseStr: RsvpResponse | null =
          raw === 'yes' || raw === 'no' || raw === 'maybe' ? raw : null;
        if (!responseStr) {
          log.warn('Ignoring an RSVP with no recognisable answer');
          return true;
        }

        // Every one of these three used to return true and write nothing, so a click that
        // arrived without what it needed looked exactly like a click that never arrived.
        // From the log alone the two are indistinguishable, and the report is "RSVP from the
        // menu bar does nothing" either way.
        const service = this.getCalendarService();
        if (!service || !accountId || !eventId) {
          log.warn(
            `Dropping an RSVP ${responseStr}: ${!service ? 'no calendar service' : !accountId ? 'no valid account id' : 'no event id'}`,
          );
          return true;
        }

        log.info(`Answering ${responseStr} to ${eventId} on ${accountId}`);
        void service.answerRsvp(accountId, eventId, responseStr);
        return true;
      }

      case 'tray.showAccount': {
        const accountId = trayAccountId(params, 'tray.showAccount');
        if (!accountId) return true;

        const manager = this.getAccountsManager();
        if (!manager) {
          // No window to switch in, so one is opened on that account.
          this.onOpenApp?.(accountId);
          return true;
        }

        manager.switchAccount(accountId);
        const win = this.getMainWindow();
        if (win) {
          win.show();
          win.focus();
        }
        return true;
      }

      case 'tray.ensureRange': {
        const targetDateMs = typeof params.targetDateMs === 'number' ? params.targetDateMs : null;
        if (targetDateMs) {
          const target = new Date(targetDateMs);
          const start = new Date(target);
          start.setDate(start.getDate() - 60);
          const end = new Date(target);
          end.setDate(end.getDate() + 60);

          const startMs = start.getTime();
          const endMs = end.getTime();
          this.visibleRangeStartMs =
            this.visibleRangeStartMs !== null
              ? Math.min(this.visibleRangeStartMs, startMs)
              : startMs;
          this.visibleRangeEndMs =
            this.visibleRangeEndMs !== null ? Math.max(this.visibleRangeEndMs, endMs) : endMs;

          const service = this.getCalendarService();
          if (service) {
            void service.ensureRange(start, end);
          }
          this.pushUpdate();
        }
        return true;
      }

      case 'tray.setCalendarCollapsed': {
        const isCollapsed = Boolean(params.isCollapsed);
        this.settingsStore.saveSetting('isCalendarCollapsed', isCollapsed);
        return true;
      }

      case 'tray.setShowCompletedTasks': {
        const show = Boolean(params.showCompletedTasks);
        this.settingsStore.saveSetting('showCompletedTasks', show);
        this.pushFilterUpdate();
        // The callback pushes the sidebar and the settings window too.
        this.onShowCompletedTasksChanged?.();
        return true;
      }

      case 'tray.setShowDeclinedEvents': {
        const show = Boolean(params.showDeclinedEvents);
        this.settingsStore.saveSetting('showDeclinedEvents', show);
        this.pushFilterUpdate();
        this.onShowDeclinedEventsChanged?.();
        return true;
      }

      // Persisted here rather than in the surface, so a rebuild cannot lose it; a filter that
      // forgets itself on every rebuild reads as broken.
      case 'tray.setHiddenCalendars': {
        const raw = params.hiddenCalendars;
        let invalidHidden = 0;
        const hidden: CalendarRef[] = Array.isArray(raw)
          ? raw.flatMap((entry) => {
              if (typeof entry !== 'object' || entry === null) {
                invalidHidden += 1;
                return [];
              }
              const candidate = entry as Record<string, unknown>;
              const accountId = parseAccountId(candidate.accountId);
              if (!accountId || typeof candidate.calendarId !== 'string') {
                invalidHidden += 1;
                return [];
              }
              return [
                {
                  accountId,
                  calendarId: canonicaliseCalendarId(candidate.calendarId),
                },
              ];
            })
          : [];
        if (invalidHidden > 0) {
          log.warn(
            `Dropped ${invalidHidden} hidden calendar row(s) with no valid account or calendar id`,
          );
        }
        this.settingsStore.saveSetting('hiddenCalendars', hidden);
        const revision = (this.settingsStore.loadSettings().hiddenCalendarsRevision ?? 0) + 1;
        this.settingsStore.saveSetting('hiddenCalendarsRevision', revision);
        log.info(`${hidden.length} calendar(s) hidden in the popover (revision ${revision})`);
        this.onHiddenCalendarsChanged?.(hidden);
        return true;
      }

      case 'tray.search': {
        const query = typeof params.query === 'string' ? params.query : '';
        const accountId = trayAccountId(params, 'tray.search', false);
        if (query) {
          log.info(`Search requested from tray${accountId ? ` in ${accountId}` : ''}`);
          this.onSearch?.(query, accountId);
        }
        return true;
      }

      case 'tray.popoverOpened': {
        this.getCalendarService()?.refreshIfStale();
        return true;
      }

      case 'tray.popoverClosed': {
        // The window widened to whatever the user paged to. Nothing reads it while the popover
        // is shut, and the popover opens on today, so it starts again from the default window
        // rather than carrying every month this session has visited.
        if (this.visibleRangeStartMs !== null || this.visibleRangeEndMs !== null) {
          this.visibleRangeStartMs = null;
          this.visibleRangeEndMs = null;
          this.pushUpdate();
        }
        return true;
      }

      case 'tray.refresh': {
        this.getCalendarService()?.pollNow();
        return true;
      }

      default:
        return false;
    }
  }

  public isCreated(): boolean {
    return this.trayCreated;
  }
}
