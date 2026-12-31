import { calculateAggregateBadge, type AccountConfig, type AccountId } from '@magic-apps/core';
import type { ArrivalBadgeState } from './dock.js';
import { appGroupContainerPath, reloadNativeWidgets } from './native-widgets.js';
import { RECENT_TRAY_MESSAGES, type TrayMessageItem } from './tray-payload.js';
import { buildWidgetCache, writeWidgetCache } from './widget-cache.js';

/** The tray's state flags; an omitted flag keeps the value the tray last cached. */
export interface TrayState {
  isOffline?: boolean;
  isRestricted?: boolean;
}

export interface TrayMenuBar {
  updateTrayData(accounts: AccountConfig[], totalUnread: number, state?: TrayState): void;
}

export interface RecentMessageSource {
  getRecentMessages(limit: number): Promise<TrayMessageItem[] | null>;
}

export interface MailboxSourcesView {
  getFocusedArrivals(): ArrivalBadgeState | undefined;
  getMailboxSource(accountId: AccountId): RecentMessageSource | undefined;
}

/**
 * Owns the attention surfaces (tray, widget cache and dock badge) and the account-keyed
 * state they read.
 *
 * The restriction set and the last logged poll total describe this launch's Atom reads.
 * The widget cache keeps each account's last good message list so a failed read does not
 * blank its widget. Both belong to the accounts they name, so `forgetAccounts` drops
 * entries for accounts that are no longer configured.
 */
export class AccountAttention {
  private readonly restrictedAccounts = new Set<AccountId>();
  private readonly lastLoggedPollApplied = new Map<AccountId, number | undefined>();
  private readonly lastWidgetMessages = new Map<AccountId, TrayMessageItem[]>();

  constructor(
    private readonly getMenuBarManager: () => TrayMenuBar,
    private readonly getMailboxSources: () => MailboxSourcesView | null,
    private readonly writeDockBadge: (count: number, arrivals?: ArrivalBadgeState) => void,
  ) {}

  public hasRestrictedAccounts(): boolean {
    return this.restrictedAccounts.size > 0;
  }

  public markRestricted(accountId: AccountId): void {
    this.restrictedAccounts.add(accountId);
  }

  public clearRestricted(accountId: AccountId): void {
    this.restrictedAccounts.delete(accountId);
  }

  /** Whether the applied unread total changed, so the caller logs the poll at info level. */
  public rememberPollApplied(accountId: AccountId, applied: number | undefined): boolean {
    if (
      this.lastLoggedPollApplied.has(accountId) &&
      this.lastLoggedPollApplied.get(accountId) === applied
    ) {
      return false;
    }
    this.lastLoggedPollApplied.set(accountId, applied);
    return true;
  }

  public forgetAccounts(liveAccountIds: readonly AccountId[]): void {
    const live = new Set(liveAccountIds);
    for (const id of this.restrictedAccounts) {
      if (!live.has(id)) this.restrictedAccounts.delete(id);
    }
    for (const id of this.lastWidgetMessages.keys()) {
      if (!live.has(id)) this.lastWidgetMessages.delete(id);
    }
    for (const id of this.lastLoggedPollApplied.keys()) {
      if (!live.has(id)) this.lastLoggedPollApplied.delete(id);
    }
  }

  /** Writes the tray alone, without the widget cache read a new snapshot costs. */
  public publishTray(focused: AccountConfig[], totalUnread: number, state: TrayState = {}): void {
    this.getMenuBarManager().updateTrayData(focused, totalUnread, {
      ...state,
      isRestricted: this.hasRestrictedAccounts(),
    });
  }

  /** Writes the tray, widget cache and dock badge together from one unread total. */
  public publishAttention(
    focused: AccountConfig[],
    totalUnread: number,
    state: TrayState = {},
  ): void {
    this.publishTray(focused, totalUnread, state);
    void this.refreshWidgetCache(focused, totalUnread);
    this.writeDockBadge(calculateAggregateBadge(focused), this.getFocusedArrivals());
  }

  /** Writes the dock badge alone, so arrival counts skip the widget cache read. */
  public publishDockBadge(focused: AccountConfig[], arrivals: ArrivalBadgeState): void {
    this.writeDockBadge(calculateAggregateBadge(focused), arrivals);
  }

  private getFocusedArrivals(): ArrivalBadgeState | undefined {
    return this.getMailboxSources()?.getFocusedArrivals();
  }

  private async refreshWidgetCache(accounts: AccountConfig[], totalUnread: number): Promise<void> {
    const sources = this.getMailboxSources();
    // The first Focus read happens before the mailbox sources exist.
    if (!sources) return;

    const messagesByAccount = new Map<AccountId, TrayMessageItem[]>();
    for (const account of accounts) {
      const source = sources.getMailboxSource(account.id);
      const messages = source ? await source.getRecentMessages(RECENT_TRAY_MESSAGES) : null;
      if (messages && messages.length > 0) {
        this.lastWidgetMessages.set(account.id, messages);
      }
      messagesByAccount.set(account.id, messages ?? this.lastWidgetMessages.get(account.id) ?? []);
    }
    const wrote = writeWidgetCache(
      buildWidgetCache(accounts, totalUnread, messagesByAccount),
      appGroupContainerPath,
    );
    if (wrote) reloadNativeWidgets();
  }
}
