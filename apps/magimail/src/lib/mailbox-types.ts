import type { AccountId } from '@magic-apps/core';
import type { NotificationCategory } from './constants.js';
import type { TrayMessageItem } from './tray-payload.js';

export type { NotificationCategory } from './constants.js';
export type { TrayMessageItem } from './tray-payload.js';

export type MailboxPollStatus = 'ok' | 'auth_required' | 'restricted' | 'network_error';

export interface AtomMessage {
  id: string;
  threadId: string;
  from: string;
  subject: string;
  snippet: string;
  link: string;
  issued: string;
  modified: string;
  /**
   * Which Gmail category tab the message arrived in, resolved by `pollNow()`.
   * The feed carries no label per entry, so `parseAtomXml` alone never sets it.
   * Consumers treat a missing value as `primary`.
   */
  category?: NotificationCategory;
}

export type TriageAction = 'archive' | 'trash' | 'markRead' | 'markUnread';

/**
 * A poll result in mailbox terms, so callers above the source do not import Atom.
 */
export interface MailboxPollEvent {
  accountId: AccountId;
  status: MailboxPollStatus;
  categoryCounts?: Map<NotificationCategory, number>;
  newMessages: AtomMessage[];
  newArrivalCount: number;
  arrivalsIncomplete: boolean;
}

/**
 * Detailed breakdown of unread mail for an account, filtered by user notification preferences.
 */
export interface UnreadBreakdown {
  /** Everything unread, in every category. Not filtered by the notification settings. */
  total: number;
  /** Unread count per Gmail category tab. */
  byCategory: Map<NotificationCategory, number>;
  /**
   * True when server backlog exceeds the feed's entry window (> 20),
   * or when feed entries could not be fully resolved.
   */
  arrivalsIncomplete: boolean;
  /** Raw unadjusted <fullcount> reported by Atom root feed (if known). */
  rawFullCount: number | null;
  /** Number of known unique items currently tracked in the ledger. */
  activeCount: number;
  /** True once the ledger has any source observation or pending local action. */
  hasState: boolean;
}

/**
 * Internal ledger representation of a tracked unread message.
 */
export interface UnreadLedgerItem {
  /** Atom message ID (decimal string or 16-hex depending on source). */
  id: string;
  /** Thread ID used for deep links (#inbox/<threadId>). */
  threadId: string;
  /** Gmail's `thread-f:` reference for the row, from a cache read. */
  threadRef?: string;
  /** Gmail's own references for the thread's messages (`msg-f:` or `msg-a:`), from a cache read. */
  messageRefs?: string[];
  /** Resolved category tab. */
  category: NotificationCategory;
  /** Whether the message is currently unread. */
  unread: boolean;
  /** Timestamp when the message was first observed (epoch ms). */
  observedAt: number;
  /** Timestamp of the message from Google (epoch ms), if available. */
  timestampMs?: number;
  /** Subject line. */
  subject?: string;
  /** Sender string ('Name <email>' or 'email'). */
  from?: string;
  /** Snippet preview. */
  snippet?: string;
  /** Source observation time that last set this row's state (epoch ms). */
  sourceAsOf?: number;
  /** A local triage intent the cache has not confirmed yet. */
  localIntent?: 'read' | 'unread' | 'removed';
  /** When that intent was dispatched or confirmed (epoch ms). */
  localIntentAt?: number;
}

/**
 * Record of a locally initiated triage action awaiting server confirmation.
 */
export interface TriagedRecord {
  /** Epoch timestamp when the action was dispatched. */
  triagedAt: number;
  /** When the driver confirmed the action, if it has. */
  acceptedAt?: number;
  /** Triage action performed. */
  action: TriageAction;
  /** Category of the message before triage. */
  category: NotificationCategory;
  /** Whether the row was unread before the optimistic change. */
  previousUnread?: boolean;
  /** The row's source watermark before the optimistic change. */
  previousSourceAsOf?: number;
  /** False when the row was already read, so the action must not move the count. */
  countsInTotal?: boolean;
}

/**
 * Event fired when an account's mailbox state (unread counts or message list) changes.
 */
export interface MailboxChangeEvent {
  accountId: AccountId;
  unread: UnreadBreakdown;
  recentMessages: TrayMessageItem[];
  delta: {
    addedMessageIds: string[];
    removedMessageIds: string[];
    countChanged: boolean;
  };
}

/**
 * A one-time verification code extracted from a recent unread email.
 */
export interface VerificationCodeItem {
  code: string;
  service?: string;
  subject: string;
  from: string;
  messageId: string;
  threadId: string;
  accountId: AccountId;
  receivedAt: number;
}

/** A verification-looking message whose code has not been extracted from its snippet. */
export type VerificationCodeCandidate = Omit<VerificationCodeItem, 'code'>;
