import type { AccountConfig } from '@magic-apps/core';
import type { MenuBarUnreadDisplay } from './settings-store.js';
import { uiString } from './strings.js';

/**
 * The `tray.update` payload: the contract with the native popover.
 *
 * Built here, in a module with no I/O, so the contract test in
 * `apps/magimail/tests/tray-payload-contract.test.ts` imports it directly and needs no
 * stubs. The fixtures it is compared against are `apps/magimail/tests/fixtures/tray-update.json`.
 */
export interface TrayUpdatePayload {
  accounts: {
    id: string;
    name: string;
    color: string;
    unreadCount: number;
    email: string;
    needsAuth: boolean;
  }[];
  totalUnread: number;
  unreadDisplay: MenuBarUnreadDisplay;
  isOffline: boolean;
  isRestricted: boolean;
}

export interface TrayUpdatePayloadInput {
  accounts: AccountConfig[];
  totalUnread: number;
  unreadDisplay: MenuBarUnreadDisplay;
  isOffline: boolean;
  isRestricted: boolean;
}

export function buildTrayPayload(input: TrayUpdatePayloadInput): TrayUpdatePayload {
  const { accounts, totalUnread, unreadDisplay, isOffline, isRestricted } = input;
  return {
    accounts: accounts.map((a) => ({
      id: a.id,
      name: a.name,
      color: a.color,
      unreadCount: a.unreadCount,
      email: a.email || '',
      needsAuth: Boolean(a.needsAuth),
    })),
    totalUnread,
    unreadDisplay,
    isOffline,
    isRestricted,
  };
}

/**
 * How many recent messages the popover is offered.
 *
 * More than the feed's current unread, because the list includes threads since
 * read; `TrayModel.retentionLimit` on the Swift side decides how many are drawn.
 */
export const RECENT_TRAY_MESSAGES = 20;

export interface TrayMessageItem {
  id: string;
  threadId: string;
  from: string;
  subject: string;
  snippet: string;
  modified?: string | Date;
  category?: string;
  /**
   * Whether the feed still lists the message, i.e. it is unread. Omitted means
   * unread, so an older caller that only ever sent the feed's entries is
   * unchanged.
   */
  unread?: boolean;
}

/**
 * The `tray.messages` payload for one account's recent thread list.
 */
export function buildTrayMessagesPayload(
  accountId: string,
  messages: TrayMessageItem[],
): { accountId: string; messages: unknown[] } {
  return {
    accountId,
    messages: messages.map((m) => ({
      id: m.id,
      threadId: m.threadId,
      from: m.from,
      subject: m.subject || uiString('notification.noSubject'),
      snippet: m.snippet,
      internalDate: m.modified ? String(new Date(m.modified).getTime()) : '',
      category: m.category ?? 'primary',
      labelIds: m.unread === false ? [] : ['UNREAD'],
    })),
  };
}
