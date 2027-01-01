import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountConfig, AccountId } from '@magic-apps/core';
import { makeWebContentsStub } from '@magic-apps/core/testing';
import {
  MAIL_ACTION_QUEUE_EXPIRY_MS,
  MAIL_ACTION_QUEUE_TICK_MS,
} from '../../../src/lib/thread-action-queue.js';
import {
  ThreadActionsController,
  type ThreadActionsPort,
} from '../../../src/main/windows/thread-actions.js';
import type { BackgroundActionHost } from '../../../src/main/windows/background-action-host.js';

const ACCOUNT_A = 'account_a' as AccountId;
const ACCOUNT_B = 'account_b' as AccountId;

const ACCOUNTS: AccountConfig[] = [
  { id: ACCOUNT_A, name: 'A', partition: 'persist:account_a', color: '#111111', unreadCount: 0 },
  { id: ACCOUNT_B, name: 'B', partition: 'persist:account_b', color: '#222222', unreadCount: 0 },
];

function makeView() {
  return { webContents: makeWebContentsStub({}) };
}

function makeHost(
  overrides: Partial<Pick<BackgroundActionHost, 'isBusyEditing'>> = {},
): BackgroundActionHost {
  return {
    wakeForAction: vi.fn(),
    isBusyEditing: vi.fn().mockResolvedValue(false),
    waitForGmail: vi.fn().mockResolvedValue(true),
    ...overrides,
  } as unknown as BackgroundActionHost;
}

function makePort(overrides: Partial<ThreadActionsPort> = {}): {
  port: ThreadActionsPort;
  triageThread: ReturnType<typeof vi.fn>;
  switchAccount: ReturnType<typeof vi.fn>;
  clearPending: ReturnType<typeof vi.fn>;
} {
  const triageThread = vi.fn().mockResolvedValue(true);
  const switchAccount = vi.fn();
  const clearPending = vi.fn();
  const port: ThreadActionsPort = {
    accounts: () => ACCOUNTS,
    activeAccountId: () => ACCOUNT_A,
    viewFor: vi.fn(() => undefined),
    isAccountLoaded: vi.fn(() => true),
    switchAccount,
    getMailboxSource: () => ({ triageThread }),
    showWindow: vi.fn(),
    focusWindow: vi.fn(),
    pendingInitialThread: vi.fn(() => undefined),
    clearPendingInitialThread: clearPending,
    ...overrides,
  };
  return { port, triageThread, switchAccount, clearPending };
}

interface Held {
  routeHoldAccountId: AccountId | null;
  deferredSwitchAccountId: AccountId | null;
  releaseRouteHold: () => void;
}

function held(c: ThreadActionsController): Held {
  return c as unknown as Held;
}

describe('the mail action queue', () => {
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('runs a queued triage once the view is free', async () => {
    vi.useFakeTimers({ now: 0 });
    const { port, triageThread, switchAccount } = makePort();
    const c = new ThreadActionsController(port, makeHost());

    c.queueMailAction({
      accountId: ACCOUNT_A,
      messageId: 'msg_1',
      action: 'archive',
      queuedAt: 1000,
    });

    await vi.advanceTimersByTimeAsync(MAIL_ACTION_QUEUE_TICK_MS);

    expect(triageThread).toHaveBeenCalledWith('msg_1', 'archive');
    // Triage never switches the account that is acting.
    expect(switchAccount).not.toHaveBeenCalled();
  });

  it('coalesces a requeue of the same pending action into one slot', async () => {
    vi.useFakeTimers({ now: 0 });
    const { port, triageThread } = makePort();
    const c = new ThreadActionsController(port, makeHost());

    c.queueMailAction({
      accountId: ACCOUNT_A,
      messageId: 'msg_1',
      action: 'archive',
      queuedAt: 1000,
    });
    c.queueMailAction({
      accountId: ACCOUNT_A,
      messageId: 'msg_1',
      action: 'archive',
      queuedAt: 5000,
    });

    await vi.advanceTimersByTimeAsync(MAIL_ACTION_QUEUE_TICK_MS);

    expect(triageThread).toHaveBeenCalledTimes(1);
  });

  it('expires a queued press once the editor has stayed busy too long', async () => {
    vi.useFakeTimers({ now: 0 });
    const busy = vi.fn().mockResolvedValue(true);
    const { port, triageThread } = makePort({
      viewFor: vi.fn().mockReturnValue(makeView()),
    });
    const c = new ThreadActionsController(port, makeHost({ isBusyEditing: busy }));

    c.queueMailAction({
      accountId: ACCOUNT_A,
      messageId: 'msg_1',
      action: 'archive',
      queuedAt: Date.now(),
    });

    await vi.advanceTimersByTimeAsync(MAIL_ACTION_QUEUE_EXPIRY_MS + 1);

    // Retried on its tick, but never run; once the editor has been busy past the
    // bound the press is dropped instead of acting against a view that won't move.
    expect(triageThread).not.toHaveBeenCalled();
  });

  it("holds an account's pending actions back from a view that is still editing", async () => {
    vi.useFakeTimers({ now: 0 });
    const busy = vi.fn().mockResolvedValue(true);
    const { port, triageThread } = makePort({
      viewFor: vi.fn().mockReturnValue(makeView()),
    });
    const c = new ThreadActionsController(port, makeHost({ isBusyEditing: busy }));

    c.queueMailAction({
      accountId: ACCOUNT_A,
      messageId: 'msg_1',
      action: 'archive',
      queuedAt: 1000,
    });

    await vi.advanceTimersByTimeAsync(MAIL_ACTION_QUEUE_TICK_MS);
    expect(triageThread).not.toHaveBeenCalled();
  });
});

describe('the route hold', () => {
  afterEach(() => vi.useRealTimers());

  it('defers a switch to another account while a thread open holds one, and applies it on release', () => {
    const { port, switchAccount } = makePort();
    const c = new ThreadActionsController(port, makeHost());

    held(c).routeHoldAccountId = ACCOUNT_A;
    expect(c.shouldSwitchNow(ACCOUNT_B, false)).toBe(false);
    expect(switchAccount).not.toHaveBeenCalled();

    held(c).deferredSwitchAccountId = ACCOUNT_B;
    held(c).releaseRouteHold();
    expect(switchAccount).toHaveBeenCalledWith(ACCOUNT_B);
  });

  it('lets a bypassing switch supersede whatever was waiting behind the hold', () => {
    const { port, switchAccount } = makePort();
    const c = new ThreadActionsController(port, makeHost());

    held(c).routeHoldAccountId = ACCOUNT_A;
    expect(c.shouldSwitchNow(ACCOUNT_B, false)).toBe(false);

    expect(c.shouldSwitchNow(ACCOUNT_B, true)).toBe(true);
    held(c).releaseRouteHold();
    expect(switchAccount).not.toHaveBeenCalled();
  });

  it('switching back to the held account cancels a switch that was waiting', () => {
    const { port, switchAccount } = makePort();
    const c = new ThreadActionsController(port, makeHost());

    held(c).routeHoldAccountId = ACCOUNT_A;
    expect(c.shouldSwitchNow(ACCOUNT_B, false)).toBe(false);

    expect(c.shouldSwitchNow(ACCOUNT_A, false)).toBe(true);
    held(c).releaseRouteHold();
    expect(switchAccount).not.toHaveBeenCalled();
  });
});

describe('dropAccount', () => {
  it('purges an account... queued actions, its hold and its waiting switch', () => {
    const { port, triageThread } = makePort();
    const c = new ThreadActionsController(port, makeHost());

    c.queueMailAction({
      accountId: ACCOUNT_A,
      messageId: 'msg_1',
      action: 'archive',
      queuedAt: 1000,
    });
    held(c).routeHoldAccountId = ACCOUNT_A;
    held(c).deferredSwitchAccountId = ACCOUNT_A;

    c.dropAccount(ACCOUNT_A);

    // The removed account's pending action is gone, so nothing drains against a dead view.
    expect(triageThread).not.toHaveBeenCalled();
    expect(c.shouldSwitchNow(ACCOUNT_B, false)).toBe(true);
  });
});
