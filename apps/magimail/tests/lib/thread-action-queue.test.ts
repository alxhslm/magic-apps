import { describe, expect, it } from 'vitest';
import type { AccountId } from '@magic-apps/core';
import {
  MAIL_ACTION_QUEUE_EXPIRY_MS,
  coalesceQueuedMailAction,
  isAccountQueuedMailAction,
  isQueuedMailActionExpired,
  mailActionQueueKey,
  type QueuedMailAction,
} from '../../src/lib/thread-action-queue.js';

const ACCOUNT = 'account_a' as AccountId;

function queued(queuedAt: number): QueuedMailAction {
  return { accountId: ACCOUNT, messageId: 'msg_1', action: 'archive', queuedAt };
}

describe('mailActionQueueKey', () => {
  it('names a slot by account, thread and action', () => {
    expect(mailActionQueueKey(ACCOUNT, 'msg_1', 'archive')).toBe('account_a:msg_1:archive');
  });
});

describe('coalesceQueuedMailAction', () => {
  it('keeps a first press timestamp when a press is retried', () => {
    const first = queued(1000);
    const retried = coalesceQueuedMailAction(first, queued(5000));
    expect(retried.queuedAt).toBe(1000);
    expect(retried).toEqual({ ...first, queuedAt: 1000 });
  });

  it('takes the press as its own first timestamp when nothing is pending', () => {
    expect(coalesceQueuedMailAction(undefined, queued(1000))).toEqual(queued(1000));
  });
});

describe('isQueuedMailActionExpired', () => {
  it('lets a fresh press through', () => {
    expect(isQueuedMailActionExpired(queued(0), MAIL_ACTION_QUEUE_EXPIRY_MS)).toBe(false);
  });

  it('holds exactly to the expiry bound', () => {
    expect(isQueuedMailActionExpired(queued(0), MAIL_ACTION_QUEUE_EXPIRY_MS + 1)).toBe(true);
  });
});

describe('isAccountQueuedMailAction', () => {
  it('matches the account at the start of a key', () => {
    expect(isAccountQueuedMailAction('account_a:msg_1:trash', ACCOUNT)).toBe(true);
  });

  it("does not match a different account's entry", () => {
    expect(isAccountQueuedMailAction('account_b:msg_1:trash', ACCOUNT)).toBe(false);
  });
});
