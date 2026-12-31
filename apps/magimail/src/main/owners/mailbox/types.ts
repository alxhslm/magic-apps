import type { AccountId } from '@magic-apps/core';
import type {
  MailboxChangeEvent,
  NotificationCategory,
  TrayMessageItem,
  TriageAction,
  UnreadBreakdown,
  VerificationCodeCandidate,
  VerificationCodeItem,
} from '../../../lib/mailbox-types.js';

export type {
  AtomMessage,
  MailboxChangeEvent,
  MailboxPollEvent,
  MailboxPollStatus,
  NotificationCategory,
  TrayMessageItem,
  TriageAction,
  TriagedRecord,
  UnreadBreakdown,
  UnreadLedgerItem,
  VerificationCodeCandidate,
  VerificationCodeItem,
} from '../../../lib/mailbox-types.js';

/**
 * Clean contract between AccountsManager/main.ts and a mailbox provider.
 */
export interface MailboxSource {
  readonly accountId: AccountId;

  /**
   * Returns the current unread count breakdown. Synchronous and 0ms.
   */
  getUnreadCounts(): UnreadBreakdown;
  /** The unread total filtered by the given categories. */
  getUnreadCountFor(categories: ReadonlySet<NotificationCategory>): number;
  /** Current monotonic revision number of the underlying ledger, if available. */
  getRevision?(): number;

  /**
   * The ledger's recent rows, read and unread, for the menu bar popover and widgets.
   * Cache and Atom feed the ledger; callers never read either source directly.
   */
  getRecentMessages(limit?: number): Promise<TrayMessageItem[]>;

  /**
   * Returns the latest one-time verification code from recent unread messages, if any.
   */
  getLatestVerificationCode(maxAgeMs?: number): Promise<VerificationCodeItem | null>;

  /**
   * The newest recent verification-looking message whose code is not in its subject
   * or snippet, for the Gmail displayed-code fallback.
   */
  getVerificationCodeCandidate?(maxAgeMs?: number): VerificationCodeCandidate | null;

  /** Reads Gmail's own displayed code for one message, with the source's cache. */
  lookupVerificationCode?(
    messageId: string,
    threadId: string,
    timeoutMs?: number,
  ): Promise<string | null>;

  /** Whether a message is still unread in the ledger, for a delayed banner. */
  isMessageUnread?(messageId: string, threadId: string): boolean;

  /**
   * Triages a thread via direct sync mutation.
   * Immediately updates local ledger state (0ms UI latency) and dispatches POST /sync/.
   */
  triageThread(threadId: string, action: TriageAction): Promise<boolean>;

  /**
   * Forces an immediate reconciliation cycle (triggers Atom poll + cache check).
   */
  refresh(): Promise<void>;

  /** The renderer noticed a mailbox change; refresh cache and poll. */
  handleMailboxChangeHint(): Promise<void>;

  /** Changes the configured poll intervals. */
  setPollIntervals(acSeconds: number, batterySeconds: number): void;

  /** Asks for a poll now, without waiting for the next interval. */
  requestImmediatePoll(): void;

  /** Unhandled new arrivals right now, readable before the first poll has run. */
  getArrivalCount?(): number;

  /** Stops the source without clearing its persisted seen state. */
  stop(): void;

  /** Stops and clears persisted state for an account that is being removed. */
  forget(): void;

  /** The window woke or was unhidden. */
  handleWindowWakeOrUnhide(): Promise<void>;

  /** Tells the poller which categories the page is currently showing. */
  setFocusAndMissingCategories(isFocused: boolean, missing: NotificationCategory[]): void;

  /**
   * Updates user notification category settings ('all' | 'primary' | 'off').
   */
  updateNotificationSettings(settings: Record<string, string>): void;

  /**
   * Subscribes to mailbox change events.
   * Returns an unsubscribe function.
   */
  onChanged(callback: (event: MailboxChangeEvent) => void): () => void;

  /**
   * Releases poller timers, listeners, and resources.
   */
  destroy(): void;
}
