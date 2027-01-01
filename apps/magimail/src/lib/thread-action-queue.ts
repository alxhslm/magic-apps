import type { AccountId } from '@magic-apps/core';
import type { TriageAction } from './mailbox-types.js';

/**
 * How often the queue is retried while anything in it is waiting on a busy view.
 *
 * A triage that a route refused is retried on this tick, so a press lands the
 * moment the editor the user is typing in hands the view back.
 */
export const MAIL_ACTION_QUEUE_TICK_MS = 5000;

/**
 * How long a queued triage is held before it is let go.
 *
 * A banner button that keeps silently dropping is the same class of failure as
 * a notification that never arrives, so the retry outlasts the usual compose;
 * an editor held for longer than this is being written in, not ignored.
 */
export const MAIL_ACTION_QUEUE_EXPIRY_MS = 15 * 60 * 1000;

/**
 * A triage pressed while the view would not leave what it was showing.
 *
 * Held rather than dropped: the usual reason for the refusal is an open compose,
 * which is a normal thing to be doing when mail arrives. Opening is deliberately
 * not held; it asks to look at something now, and raising the window later, over
 * whatever the user moved on to, is worse than not moving at all.
 */
export interface QueuedMailAction {
  accountId: AccountId;
  messageId: string;
  action: TriageAction;
  /** When the press first landed, not when it was last retried. */
  queuedAt: number;
}

/** The identity of a pending action: one slot per account, thread and action. */
export function mailActionQueueKey(
  accountId: AccountId,
  messageId: string,
  action: TriageAction,
): string {
  return `${accountId}:${messageId}:${action}`;
}

/**
 * The slot a requeued press lands in.
 *
 * Keeps the first press's timestamp, so a press retried every five seconds still
 * expires fifteen minutes after it was made rather than never.
 */
export function coalesceQueuedMailAction(
  existing: QueuedMailAction | undefined,
  next: QueuedMailAction,
): QueuedMailAction {
  return existing ? { ...next, queuedAt: existing.queuedAt } : next;
}

/** Whether a pending action has been held past its expiry. */
export function isQueuedMailActionExpired(item: QueuedMailAction, now: number): boolean {
  return now - item.queuedAt > MAIL_ACTION_QUEUE_EXPIRY_MS;
}

/** Whether a queue key names the account, for purging one account's pending actions. */
export function isAccountQueuedMailAction(key: string, accountId: AccountId): boolean {
  return key.startsWith(`${accountId}:`);
}
