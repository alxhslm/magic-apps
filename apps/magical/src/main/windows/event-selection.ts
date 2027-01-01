/**
 * Which event is on screen for each account, and the links and copy/share actions on it.
 *
 * Split out of `AccountsManager` because it needs no renderer: the selection is per-account
 * state fed by the panel channel and the editor route, resolved against the cached events,
 * and read back by the menu and toolbar. Moving it out lets the pure link rules and these
 * actions be tested without building a view.
 */
import { clipboard, ipcMain, type IpcMainEvent, type WebContents } from 'electron';
import {
  buildEventLink,
  eventForSelectedId,
  shareableEid,
  shareableEventLink,
  shareableWebEventLink,
} from '../../lib/event-links.js';
import { GCAL_EVENT_SELECTION_CHANNEL } from '../../lib/constants.js';
import type { ViewMode } from '../../lib/calendar-routes.js';
import type { NormalizedCalendarEvent } from '../../lib/calendar-decoder.js';
import type { AccountId } from '@magic-apps/core';
import { createLogger } from '@magic-apps/core/logger';

const log = createLogger('EventSelection');

/** The window-side facts these actions read, supplied by the manager's host. */
export interface EventSelectionDeps {
  /** The account in the window, or undefined before any view exists. */
  activeAccountId: () => AccountId | undefined;
  /** The mode an account's view is in, so the Tasks tab, which draws no grid, stops a share. */
  viewModeFor: (accountId: AccountId) => ViewMode;
  /** The account a webContents belongs to, for the selection IPC: the view is the account. */
  accountForSender: (sender: WebContents) => AccountId | undefined;
  /** Whether the active view is alive enough to offer a share. */
  canShare: () => boolean;
  /** Puts an event link into the macOS share picker. */
  shareLink: (link: string) => void;
  /** The events a poller has cached for an account, for resolving the id on screen. */
  eventsForAccount: (accountId: AccountId) => readonly NormalizedCalendarEvent[];
}

/**
 * The event each account's view is showing, as the page named it.
 *
 * Two sources, kept apart because they answer different questions. A detail panel names its
 * event on the page, and the editor names one in the route; the editor has no panel, so the
 * page reporting none must not clear the event the route named.
 */
export class EventSelectionController {
  /** Fired when the event on screen changes, and with nothing when it goes away. */
  public onEventSelectionChanged?: (eid: string | undefined, accountId: AccountId) => void;

  private readonly panelEids = new Map<string, string>();
  private readonly editorEids = new Map<string, string>();
  /** Takes this window's selection listener back off `ipcMain` when the window goes. */
  private readonly removeChannel: () => void;

  constructor(private readonly deps: EventSelectionDeps) {
    const listener = (event: IpcMainEvent, payload: { eid?: string | null }) => {
      const accountId = this.deps.accountForSender(event.sender);
      if (!accountId) return;
      this.setPanelEid(accountId, payload?.eid ?? undefined);
    };
    ipcMain.on(GCAL_EVENT_SELECTION_CHANNEL, listener);
    this.removeChannel = () => ipcMain.removeListener(GCAL_EVENT_SELECTION_CHANNEL, listener);
  }

  /**
   * Takes the selection channel back off `ipcMain` and drops what each account showed.
   *
   * `ipcMain` outlives every window, so a listener left on it keeps the closed controller
   * and its window deps alive for the life of the process.
   */
  public dispose(): void {
    this.removeChannel();
    this.panelEids.clear();
    this.editorEids.clear();
  }

  /** Records the event a full-screen editor's route names. The manager reads the route. */
  setEditorEid(accountId: AccountId, eid: string | undefined): void {
    this.setSelectedEid(accountId, eid, this.editorEids);
  }

  /** Releases the window-side state for an account the store no longer has. */
  dropAccount(accountId: AccountId): void {
    this.panelEids.delete(accountId);
    this.editorEids.delete(accountId);
  }

  /**
   * Announces what the account now on screen shows, once it has taken the place of the one
   * that went away.
   */
  notifySelectedEvent(accountId: AccountId): void {
    this.onEventSelectionChanged?.(this.getSelectedEventId(), accountId);
  }

  /** Records the event a detail panel has open. */
  private setPanelEid(accountId: AccountId, eid: string | undefined): void {
    this.setSelectedEid(accountId, eid, this.panelEids);
  }

  /**
   * Records one source's event for an account, and announces when the account in the window
   * ends up showing a different event.
   *
   * The comparison is on what the account is showing rather than on the one store, because a
   * panel closing while the editor is open changes that store and not the view.
   */
  private setSelectedEid(
    accountId: AccountId,
    eid: string | undefined,
    store: Map<string, string>,
  ): void {
    const previous = this.eventFor(accountId);
    if (eid) store.set(accountId, eid);
    else store.delete(accountId);
    if (accountId !== this.deps.activeAccountId()) return;
    const next = this.eventFor(accountId);
    if (previous === next) return;
    this.onEventSelectionChanged?.(next, accountId);
  }

  /** The editor's event for an account, falling back to a panel's. */
  private eventFor(accountId: AccountId): string | undefined {
    return this.editorEids.get(accountId) ?? this.panelEids.get(accountId);
  }

  /**
   * The id of the entry in view, or undefined.
   *
   * The editor wins over a panel, because a view cannot be showing both: opening the editor
   * from a panel covers it, and the panel's report would otherwise outlive it.
   *
   * Nothing is filtered by kind, because Google's event route opens a task and a working
   * location as it opens an appointment. The Tasks tab is the one place with nothing to
   * share: it draws task rows rather than the calendar grid, and a link from there would
   * name an event the user cannot see.
   */
  getSelectedEventId(): string | undefined {
    const accountId = this.deps.activeAccountId();
    if (!accountId) return undefined;
    if (this.deps.viewModeFor(accountId) === 'tasks') return undefined;
    return this.eventFor(accountId);
  }

  /**
   * The link a share should offer for the event on screen, or undefined when there is none.
   *
   * Resolved through the cached events rather than used as the page drew it, because a
   * panel's id names an occurrence whose event inherited the series instance's own. See
   * `shareableEid` for what that changes.
   */
  getSelectedEventLink(): string | undefined {
    const eid = this.selectedEventEid();
    return eid ? shareableEventLink(eid) : undefined;
  }

  /**
   * The same event as an https address, for a recipient who has neither app.
   *
   * The second of the two forms a share offers, and never the one the picker is handed: a
   * link that opens natively on the recipient's phone is the better default. See
   * `shareableEventLink` for why there are two.
   */
  getSelectedEventWebLink(): string | undefined {
    const eid = this.selectedEventEid();
    return eid ? shareableWebEventLink(eid) : undefined;
  }

  /**
   * The same event on `magical://`, which is the local and automation form.
   *
   * Not a share: this one is for the person at this Mac, pasting it into a Shortcut, Raycast
   * or a terminal. Nothing on screen shows a `magical://` link, so without this item there
   * is no way to obtain one, and the `eid` these links are built from is not visible anywhere
   * either.
   *
   * Built by `buildEventLink` rather than assembled here, so the reveal a banner sends and
   * the link this menu hands out are the same string. That carries the account id and the
   * occurrence's `at`, because an `eid` names an event but not where it sits and a reveal
   * routes to its day before its chip exists.
   *
   * An event outside the polled window has no start time, and a link without `at` is one this
   * app refuses: `openDeepLink` cannot route to an event it cannot place, so copying one would
   * hand out a link that fails on arrival. The item dims instead, which is why it reads
   * `getSelectedEventAppLink` rather than the shared `isEventSelected` the other three use.
   */
  getSelectedEventAppLink(): string | undefined {
    const event = this.selectedEvent();
    const accountId = this.deps.activeAccountId();
    if (!event || !accountId) return undefined;
    return buildEventLink(event, accountId);
  }

  /** Puts the event on screen's link on the clipboard. Does nothing when nothing is in view. */
  copySelectedEventLink(): boolean {
    const link = this.getSelectedEventLink();
    if (!link) return false;
    clipboard.writeText(link);
    log.info('Copied the selected event link');
    return true;
  }

  /** Puts the event on screen's `magical://` link on the clipboard, for a shortcut or a script. */
  copySelectedEventAppLink(): boolean {
    const link = this.getSelectedEventAppLink();
    if (!link) return false;
    clipboard.writeText(link);
    log.info('Copied the selected event app link');
    return true;
  }

  /** Puts the event on screen's web address on the clipboard, for a recipient without the app. */
  copySelectedEventWebLink(): boolean {
    const link = this.getSelectedEventWebLink();
    if (!link) return false;
    clipboard.writeText(link);
    log.info('Copied the selected event web link');
    return true;
  }

  /** Opens the macOS share picker on the event on screen's link. */
  shareSelectedEvent(): boolean {
    const link = this.getSelectedEventLink();
    if (!link || !this.deps.canShare()) return false;
    this.deps.shareLink(link);
    return true;
  }

  /** The cached event the panel on screen names. */
  private selectedEvent(): NormalizedCalendarEvent | undefined {
    const eid = this.getSelectedEventId();
    if (!eid) return undefined;
    return eventForSelectedId(this.eventsForActiveAccount(), eid);
  }

  /**
   * The `eid` of the event on screen, resolved through the cache.
   *
   * Shared by both link forms so they cannot answer about different occurrences, which is
   * the failure `shareableEid` exists to prevent.
   */
  private selectedEventEid(): string | undefined {
    const eid = this.getSelectedEventId();
    if (!eid) return undefined;
    // No `?? eid`: `shareableEid` answers undefined both for an id nothing cached accounts for
    // (handled before this, by `getSelectedEventId`) and for a cached block that is not an
    // appointment. Falling back would share the block it just refused.
    return shareableEid(eid, this.eventsForActiveAccount());
  }

  /** The events the active account has cached, for resolving a panel's id. */
  private eventsForActiveAccount(): readonly NormalizedCalendarEvent[] {
    const accountId = this.deps.activeAccountId();
    return (accountId ? this.deps.eventsForAccount(accountId) : undefined) ?? [];
  }
}
