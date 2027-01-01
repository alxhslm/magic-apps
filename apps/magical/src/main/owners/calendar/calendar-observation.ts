import { ipcMain, type IpcMainEvent, type WebContents, type WebContentsView } from 'electron';
import { viewIsAlive, type AccountId } from '@magic-apps/core';
import { createLogger } from '@magic-apps/core/logger';
import {
  CALENDAR_BASE_URL,
  CALENDAR_LIST_CHANNEL,
  GCAL_EDIT_WINDOW_CHANNEL,
} from '../../../lib/constants.js';
import {
  mergeCalendarList,
  resolveCalendarList,
  type RawCalendar,
} from '../../../lib/calendar-list.js';
import { decodedEventId } from '../../../lib/event-links.js';
import { isEditableEid, openEventEditWindow } from '../../windows/event-edit-window.js';
import { loadSettings } from '../settings/settings-store.js';
import type { AccountStore } from '../accounts/account-store.js';
import type { CalendarAccount } from '../accounts/accounts.js';
import { observeCalendarIds } from './calendar-identity.js';
import { observeSyncState } from './calendar-sync-state.js';
import { DOMCalendarMetadataProvider } from './calendar-provider.js';

const log = createLogger('CalendarObservation');

/**
 * calendar-observation.ts
 *
 * Takes what each account's own Google Calendar view reports, and writes what it learns to
 * the account record.
 *
 * Everything here decides which account it is acting for by which view sent the message,
 * never by what the message says: a renderer naming its own account could name another's,
 * and the view already is the account.
 *
 * Four things arrive. The calendar ids the view's first range request names, and the sync
 * state a direct write reuses, are watched on the partition (`calendar-identity.ts`,
 * `calendar-sync-state.ts`). The calendar list and identity come out of the view's own sync
 * response. The rows only the rendered sidebar knows about, Birthdays and Tasks, are read
 * after the page has painted. The fourth asks for an event's editor in a window of its own.
 *
 * The window it belongs to keeps what its own state needs: the timeframe, date and span the
 * view reports, and the date lock built on them, stay with `AccountsManager`.
 */

/** What the observer reads from the window it belongs to. */
export interface CalendarObservationOptions {
  /** The canonical account list, and the record each discovery is written to. */
  readonly store: AccountStore;
  readonly viewFor: (accountId: AccountId) => WebContentsView | undefined;
  /** The account whose view sent a message, never the account the message names. */
  readonly accountForSender: (sender: WebContents) => AccountId | undefined;
  /** Whether the main window has gone, so a read that lands late writes nothing. */
  readonly windowIsDestroyed: () => boolean;
  /** The account's own view posted a sync mutation, so a poll is due sooner. */
  readonly onSyncMutation: (accountId: AccountId) => void;
}

export class CalendarObservation {
  /**
   * The disposer for each account's observers.
   *
   * The listeners sit on the partition's session, which outlives the account: without
   * holding the disposer, a removed account keeps listeners that mutate its dead record
   * and write `accounts.json` on every request its partition ever sees again.
   */
  private readonly observers = new Map<AccountId, () => void>();
  /** Accounts whose sidebar read is already waiting for a paint, so a reload cannot stack them. */
  private readonly metadataSyncsInFlight = new Set<string>();
  /**
   * The calls that take this owner's channels back off `ipcMain`.
   *
   * `ipcMain` outlives every window, so a listener left on it is never dropped: each
   * rebuild leaves two more for the life of the process, each holding the closed owner and
   * the account store it captured.
   */
  private readonly channels: (() => void)[] = [];

  constructor(private readonly options: CalendarObservationOptions) {}

  /** Takes every observer and channel this registered back off the session and `ipcMain`. */
  public dispose(): void {
    for (const stop of this.observers.values()) stop();
    this.observers.clear();
    for (const remove of this.channels) remove();
    this.channels.length = 0;
  }

  /** Puts one channel on `ipcMain`, keeping the call that takes it off again for `dispose`. */
  private listen<Payload>(
    channel: string,
    listener: (event: IpcMainEvent, payload: Payload) => void,
  ): void {
    ipcMain.on(channel, listener);
    this.channels.push(() => ipcMain.removeListener(channel, listener));
  }

  /**
   * Releases what was learned for an account the store no longer has.
   *
   * The partition and its cookies stay on disk deliberately, but the observers do not:
   * they belong to a record that no longer exists.
   */
  public forgetAccount(accountId: AccountId): void {
    this.metadataSyncsInFlight.delete(accountId);
    this.observers.get(accountId)?.();
    this.observers.delete(accountId);
  }

  /**
   * Records the calendars an account's view asks Google for.
   *
   * Set up once per partition, alongside the session configuration, because the
   * observation has to be in place before the view's first request; that request is
   * often the only one naming the full set. Merges rather than replaces: a single
   * request may name just one subscribed calendar.
   */
  public observe(account: CalendarAccount): void {
    this.observers.get(account.id)?.();

    const stopIds = observeCalendarIds(account.partition, (calendarIds) => {
      const known = account.calendarIds ?? [];
      const merged = [...known];
      for (const id of calendarIds) if (!merged.includes(id)) merged.push(id);
      if (merged.length === known.length) return;

      this.options.store.update(account.id, (current) => {
        current.calendarIds = merged;
      });
    });

    // The same view's `sync.sync` traffic carries the sync state a direct write reuses;
    // see `calendar-sync-state.ts`.
    const stopSyncState = observeSyncState(account.partition, () => {
      this.options.onSyncMutation(account.id);
    });

    this.observers.set(account.id, () => {
      stopIds();
      stopSyncState();
    });
  }

  /**
   * Takes the calendar list a view reports out of its own sync response.
   *
   * This is better than what the DOM extraction produces and overwrites it. The extraction
   * stays for the window before a view has been served a full sync, which is the only
   * response carrying the list; later ones are deltas.
   */
  public receiveCalendarList(): void {
    this.listen<RawCalendar[] | { calendars?: RawCalendar[]; gaiaId?: string; apiKey?: string }>(
      CALENDAR_LIST_CHANNEL,
      (event, payload) => {
        const raw = Array.isArray(payload) ? payload : (payload?.calendars ?? []);
        const gaiaId = !Array.isArray(payload) ? payload?.gaiaId : undefined;
        const apiKey = !Array.isArray(payload) ? payload?.apiKey : undefined;

        const accountId = this.options.accountForSender(event.sender);
        if (accountId === undefined) return;
        const accounts = this.options.store.list();
        const account = accounts.find((a) => a.id === accountId);
        if (!account) return;

        let changed = false;
        const nextGaiaId = gaiaId && account.gaiaId !== gaiaId ? gaiaId : account.gaiaId;
        const nextApiKey = apiKey && account.apiKey !== apiKey ? apiKey : account.apiKey;
        let nextCalendars = account.calendars;
        let nextCalendarIds = account.calendarIds;

        if (nextGaiaId !== account.gaiaId) changed = true;
        if (nextApiKey !== account.apiKey) changed = true;

        if (Array.isArray(raw) && raw.length > 0) {
          const calendars = mergeCalendarList(
            account.calendars ?? [],
            resolveCalendarList(raw),
            account.color,
          );

          if (JSON.stringify(account.calendars ?? []) !== JSON.stringify(calendars)) {
            nextCalendars = calendars;
            const knownIds = new Set(account.calendarIds ?? []);
            for (const cal of calendars) knownIds.add(cal.id);
            nextCalendarIds = [...knownIds];
            changed = true;
          }
        }

        if (changed) {
          this.options.store.update(accountId, (current) => {
            current.gaiaId = nextGaiaId;
            current.apiKey = nextApiKey;
            current.calendars = nextCalendars;
            current.calendarIds = nextCalendarIds;
          });
          log.info(`Account ${accountId} updated calendars/identity from its own view`);
        }
      },
    );
  }

  /**
   * Opens an event's editor in a window when a view's panel asks for it.
   *
   * The partition comes from the account so the window is already signed in. The index is
   * the account's position in the list, the same convention the pollers use.
   */
  public receivePopoutRequests(): void {
    this.listen<{ eid?: string }>(GCAL_EDIT_WINDOW_CHANNEL, (event, payload) => {
      const eid = payload?.eid;

      const accountId = this.options.accountForSender(event.sender);
      if (accountId === undefined) return;

      const accounts = this.options.store.list();
      const account = accounts.find((a) => a.id === accountId);
      if (!account) return;
      if (!isEditableEid(eid)) {
        log.info('Event editor skipped an id Google will not load:', decodedEventId(eid));
        return;
      }

      const index = accounts.indexOf(account);
      openEventEditWindow({
        eid,
        partition: account.partition,
        accountIndex: index >= 0 ? index : 0,
        email: account.email,
        account,
        settingsStore: { loadSettings },
      });
    });
  }

  /**
   * Adds the calendars only the rendered sidebar knows about.
   *
   * Birthdays and Tasks are shown there and are in no list Google sends, so without this
   * an account has no name or colour for either, and a contact's birthday falls back to
   * the account's own colour.
   *
   * It adds and never updates. Everything else comes from the page's own data, which
   * states the name Google shows and the colour it paints. What the sidebar renders has
   * been measured to differ on colour, so a calendar the page named keeps the page's value.
   *
   * Returns whether the page had drawn any rows to read. A read that finds none is a
   * sidebar that has not painted yet rather than an account with no calendars, which is
   * what `syncCalendarMetadataAfterPaint` waits on.
   */
  public async syncCalendarMetadata(accountId: AccountId): Promise<boolean> {
    if (this.options.windowIsDestroyed()) return false;
    const account = this.options.store.get(accountId);
    const view = this.options.viewFor(accountId);
    if (!account || !viewIsAlive(view)) return false;

    try {
      const provider = new DOMCalendarMetadataProvider(view);
      const calendars = await provider.fetchCalendars();
      if (this.options.windowIsDestroyed() || !viewIsAlive(view)) return false;
      if (!calendars || calendars.length === 0) return false;

      const current = account.calendars ?? [];
      const updatedMap = new Map(current.map((c) => [c.id, c]));
      let hasChanges = false;

      // Only the calendars nothing else reports. `calendar-list.ts` reads the rest off the
      // page Google served, which states the name it shows and the colour it paints;
      // this runs later and would otherwise overwrite both with what the sidebar renders,
      // which has been measured wrong on colour. What it alone can see is Birthdays and
      // Tasks: Google shows them in the sidebar and serves neither as a calendar.
      for (const cal of calendars) {
        if (updatedMap.has(cal.id)) continue;
        hasChanges = true;
        updatedMap.set(cal.id, {
          id: cal.id,
          name: cal.name || cal.id,
          color: cal.color || account.color,
        });
      }

      if (hasChanges || !account.calendars) {
        const calendars = Array.from(updatedMap.values());
        const knownIds = new Set(account.calendarIds ?? []);
        for (const cal of calendars) {
          knownIds.add(cal.id);
        }
        this.options.store.update(accountId, (current) => {
          current.calendars = calendars;
          current.calendarIds = Array.from(knownIds);
        });
      }
      return true;
    } catch (e) {
      // Settings then lists calendars by raw id instead of by name.
      log.warn(`Could not sync calendar metadata for ${accountId}:`, e);
      return false;
    }
  }

  /**
   * Reads the sidebar's calendar rows once it has drawn them.
   *
   * `did-finish-load` is the document settling, not the sidebar painting, and the rows this
   * needs arrive some time after. A single fixed wait has to guess, and both guesses are
   * wrong: too short and a slow paint loses Birthdays and Tasks for the whole session,
   * because an empty read returns early and nothing looks again; too long and every load
   * pays it. Looking at once and doubling the wait costs a painted sidebar one read and
   * still reaches a slow one.
   */
  public async syncCalendarMetadataAfterPaint(accountId: AccountId): Promise<void> {
    if (this.metadataSyncsInFlight.has(accountId)) return;
    this.metadataSyncsInFlight.add(accountId);
    try {
      let delay = 250;
      for (;;) {
        if (await this.syncCalendarMetadata(accountId)) return;
        if (this.options.windowIsDestroyed()) return;
        const view = this.options.viewFor(accountId);
        // A page that has left Calendar, or gone entirely, has no sidebar to wait for.
        if (!viewIsAlive(view)) return;
        if (!view.webContents.getURL().startsWith(`${CALENDAR_BASE_URL}/calendar/`)) return;
        if (delay > 2000) return;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, delay);
          timer.unref?.();
        });
        delay *= 2;
      }
    } finally {
      this.metadataSyncsInFlight.delete(accountId);
    }
  }
}
