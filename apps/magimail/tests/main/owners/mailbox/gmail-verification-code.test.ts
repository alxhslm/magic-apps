import type { AccountId } from '@magic-apps/core';
import { describe, expect, it, vi } from 'vitest';
import vm from 'node:vm';
import type { WebContentsView } from 'electron';
import {
  GMAIL_OTP_CARD_SELECTOR,
  OTP_NEGATIVE_CACHE_MS,
  VerificationCodeFallback,
  buildOtpCodeReadScript,
  expectedOtpMessageRefs,
  pickDisplayedVerificationCode,
  GmailVerificationCodeReader,
  type GmailVerificationCodeReadResult,
} from '../../../../src/main/owners/mailbox/gmail-verification-code.js';

const ACCOUNT = 'account_work' as AccountId;
const THREAD_HEX = '1a00000000000002';
const THREAD_DECIMAL = '1873497444986126338';

function card(options: { id?: string; labels?: string[]; visible?: boolean } = {}) {
  const labels = options.labels ?? [];
  return {
    getAttribute: (name: string) => (name === 'data-card-id' ? (options.id ?? null) : null),
    checkVisibility: () => options.visible ?? true,
    querySelectorAll: (selector: string) =>
      selector === '[aria-label]'
        ? labels.map((label) => ({
            getAttribute: (attr: string) => (attr === 'aria-label' ? label : null),
          }))
        : [],
  };
}

function runPageScript(script: string, cards: unknown[]) {
  const document = {
    documentElement: { lang: 'en' },
    body: {},
    querySelectorAll: (selector: string) => (selector === GMAIL_OTP_CARD_SELECTOR ? cards : []),
    querySelector: () => null,
  };
  const win: Record<string, unknown> = {
    document,
    Date,
    setTimeout,
    clearTimeout,
    Promise,
    Array,
    Object,
    String,
    TypeError,
    console: { debug: () => {}, warn: () => {}, error: () => {} },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
  };
  win.window = win;
  return vm.runInNewContext(script, win) as Promise<{ status: string; labels: string[] }>;
}

describe('expectedOtpMessageRefs', () => {
  it('converts hex and decimal message ids to one msg-f reference', () => {
    expect(expectedOtpMessageRefs([THREAD_HEX, THREAD_DECIMAL])).toEqual([
      `msg-f:${THREAD_DECIMAL}`,
    ]);
    expect(expectedOtpMessageRefs([`thread-f:${THREAD_DECIMAL}`])).toEqual([
      `msg-f:${THREAD_DECIMAL}`,
    ]);
  });

  it('ignores ids Gmail cannot name as a message reference', () => {
    expect(expectedOtpMessageRefs(['FMfcgzGcanonicalThread001', '', undefined])).toEqual([]);
  });
});

describe('pickDisplayedVerificationCode', () => {
  it('reads the spaced code from Gmail the same way the visible text reads it', () => {
    expect(pickDisplayedVerificationCode(['1 2 3 4 5 6', 'Copy code'])).toBe('123456');
    expect(pickDisplayedVerificationCode(['G- 123456'])).toBe('G-123456');
    expect(pickDisplayedVerificationCode(['Code requested'])).toBeNull();
  });
});

describe('buildOtpCodeReadScript', () => {
  it('returns card labels when the matching message card is already in the document', async () => {
    const script = buildOtpCodeReadScript([`msg-f:${THREAD_DECIMAL}`], 0);
    const result = await runPageScript(script, [
      card({ id: '0:msg-f:9:otp', labels: ['9 9 9 9 9 9'] }),
      card({ id: `0:msg-f:${THREAD_DECIMAL}:otp`, labels: ['1 2 3 4 5 6'] }),
    ]);
    expect(result).toMatchObject({ status: 'found', labels: ['1 2 3 4 5 6'] });
  });

  it('finds the label when a matching card wrapper without one follows it', async () => {
    const script = buildOtpCodeReadScript([`msg-f:${THREAD_DECIMAL}`], 0);
    const result = await runPageScript(script, [
      card({ id: `0:msg-f:${THREAD_DECIMAL}:otp`, labels: ['1 2 3 4 5 6'] }),
      card({ id: `0:msg-f:${THREAD_DECIMAL}:otp`, labels: [] }),
    ]);
    expect(result).toMatchObject({ status: 'found', labels: ['1 2 3 4 5 6'] });
  });

  it('ignores a label that is not a code and keeps waiting for the code label', async () => {
    const script = buildOtpCodeReadScript([`msg-f:${THREAD_DECIMAL}`], 0);
    const result = await runPageScript(script, [
      card({ id: `0:msg-f:${THREAD_DECIMAL}:otp`, labels: ['Copy code', '1 2 3 4 5 6'] }),
    ]);
    expect(result).toMatchObject({ status: 'found', labels: ['1 2 3 4 5 6'] });
  });

  it('picks the matching card rather than another message in the same thread', async () => {
    const script = buildOtpCodeReadScript([`msg-f:${THREAD_DECIMAL}`], 0);
    const result = await runPageScript(script, [
      card({ id: '0:msg-f:123:otp', labels: ['1 1 1 1 1 1'] }),
    ]);
    expect(result).toEqual({ status: 'none', labels: [] });
  });

  it('reads the only card when no message reference is available', async () => {
    const script = buildOtpCodeReadScript([], 0);
    const result = await runPageScript(script, [
      card({ id: '0:msg-f:123:otp', labels: ['1 1 1 1 1 1'] }),
    ]);
    expect(result).toMatchObject({ status: 'found', labels: ['1 1 1 1 1 1'] });
  });

  it('refuses to guess between multiple cards when no message reference is available', async () => {
    const script = buildOtpCodeReadScript([], 0);
    const result = await runPageScript(script, [
      card({ id: '0:msg-f:456:otp', labels: ['2 2 2 2 2 2'] }),
      card({ id: '0:msg-f:789:otp', labels: ['3 3 3 3 3 3'] }),
    ]);
    expect(result).toEqual({ status: 'none', labels: [] });
  });

  it('reads the card by its hook and accessible name, not the English button label', () => {
    const script = buildOtpCodeReadScript([], 1000);
    expect(script).toContain(':otp');
    expect(script).toContain('[aria-label]');
    expect(script).not.toContain('Copy code');
    expect(script).not.toContain('clipboard');
  });
});

describe('GmailVerificationCodeReader', () => {
  function fakeView(
    options: {
      routeGuardAllows?: boolean;
      precheck?: { status: 'found' | 'none' | 'timeout'; labels: string[] };
      wait?: { status: 'found' | 'none' | 'timeout'; labels: string[] };
      throwOnRead?: boolean;
    } = {},
  ) {
    let url = 'https://mail.google.com/mail/u/0/#inbox';
    let title = 'Inbox';
    const scripts: string[] = [];
    const wc = {
      isDestroyed: () => false,
      getURL: () => url,
      getTitle: () => title,
      executeJavaScript: vi.fn(async (script: string) => {
        scripts.push(script);
        if (script.includes('__magimailPrevHash = location.hash')) {
          if (options.routeGuardAllows === false) return false;
          url = `https://mail.google.com/mail/u/0/#inbox/${THREAD_HEX}`;
          title = 'Target - Gmail';
          return '';
        }
        if (script.includes("label: 'thread-route'")) return title;
        if (script.includes("label: 'thread-dom'")) return true;
        if (script.includes("label: 'thread-control'")) {
          return { ok: true, reason: 'settled', selector: 'act=2', elapsedMs: 1 };
        }
        if (script.includes("label: 'gmail-otp-code'")) {
          if (options.throwOnRead) throw new Error('page gone');
          if (script.includes('if (0 <= 0)')) {
            return options.precheck ?? { status: 'none', labels: [] };
          }
          return options.wait ?? { status: 'timeout', labels: [] };
        }
        if (script.includes('delete window.__magimailPrevHash')) {
          url = 'https://mail.google.com/mail/u/0/#inbox';
          return undefined;
        }
        if (script.includes('[data-legacy-thread-id=')) return false;
        return false;
      }),
    };
    return {
      view: { webContents: wc } as unknown as WebContentsView,
      scripts,
    };
  }

  it('reads a card already in the current view without routing or restoring', async () => {
    const { view, scripts } = fakeView({
      precheck: { status: 'found', labels: ['6 5 4 3 2 1'] },
    });
    const release = vi.fn();
    const reader = new GmailVerificationCodeReader({
      wake: async () => ({ view, release }),
    });

    const result = await reader.read(ACCOUNT, THREAD_HEX, [THREAD_HEX]);

    expect(result).toEqual({ code: '654321', reason: 'found', routed: false });
    expect(scripts.some((s) => s.includes("label: 'thread-route'"))).toBe(false);
    expect(scripts.some((s) => s.includes('delete window.__magimailPrevHash'))).toBe(false);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('routes, waits for the card, reads the code, and restores the previous route', async () => {
    const { view, scripts } = fakeView({
      wait: { status: 'found', labels: ['1 2 3 4 5 6'] },
    });
    const release = vi.fn();
    const reader = new GmailVerificationCodeReader({
      wake: async () => ({ view, release }),
    });

    const result = await reader.read(ACCOUNT, THREAD_HEX, [THREAD_HEX]);

    expect(result).toEqual({ code: '123456', reason: 'found', routed: true });
    expect(scripts.some((s) => s.includes("label: 'thread-dom'"))).toBe(true);
    expect(scripts.some((s) => s.includes('delete window.__magimailPrevHash'))).toBe(true);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('uses Gmail mark unread on the open thread before restoring the route', async () => {
    const { view, scripts } = fakeView({
      wait: { status: 'found', labels: ['1 2 3 4 5 6'] },
    });
    const reader = new GmailVerificationCodeReader({
      wake: async () => ({ view, release: vi.fn() }),
    });

    const result = await reader.read(ACCOUNT, THREAD_HEX, [THREAD_HEX], 5000, {
      restoreUnread: true,
    });

    expect(result).toMatchObject({
      code: '123456',
      reason: 'found',
      routed: true,
      unreadRestored: true,
    });
    const control = scripts.findIndex((s) => s.includes("label: 'thread-control'"));
    const restore = scripts.findIndex((s) => s.includes('delete window.__magimailPrevHash'));
    expect(control).toBeGreaterThan(-1);
    expect(restore).toBeGreaterThan(control);
  });

  it('bounds the wake with the lookup deadline', async () => {
    vi.useFakeTimers();
    try {
      const release = vi.fn();
      const reader = new GmailVerificationCodeReader({
        wake: () => new Promise(() => {}),
      });
      const pending = reader.read(ACCOUNT, THREAD_HEX, [THREAD_HEX], 100);
      await vi.advanceTimersByTimeAsync(100);
      await expect(pending).resolves.toEqual({
        code: null,
        reason: 'unavailable',
        routed: false,
      });
      expect(release).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports unavailable when the view refuses to route over unsaved work', async () => {
    const { view } = fakeView({ routeGuardAllows: false });
    const release = vi.fn();
    const reader = new GmailVerificationCodeReader({
      wake: async () => ({ view, release }),
    });

    const result = await reader.read(ACCOUNT, THREAD_HEX, [THREAD_HEX]);

    expect(result).toEqual({ code: null, reason: 'unavailable', routed: false });
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('reports no-code when the card exists but carries no usable code', async () => {
    const { view } = fakeView({ wait: { status: 'found', labels: ['Copy code'] } });
    const reader = new GmailVerificationCodeReader({
      wake: async () => ({ view, release: vi.fn() }),
    });

    await expect(reader.read(ACCOUNT, THREAD_HEX, [THREAD_HEX])).resolves.toEqual({
      code: null,
      reason: 'no-code',
      routed: true,
    });
  });

  it('reports no-code when the card wait hits the deadline, so the miss is cached', async () => {
    const { view } = fakeView({ wait: { status: 'timeout', labels: [] } });
    const reader = new GmailVerificationCodeReader({
      wake: async () => ({ view, release: vi.fn() }),
    });

    await expect(reader.read(ACCOUNT, THREAD_HEX, [THREAD_HEX])).resolves.toEqual({
      code: null,
      reason: 'no-code',
      routed: true,
    });
  });

  it('reports unavailable when the page cannot be read', async () => {
    const { view } = fakeView({ throwOnRead: true });
    const reader = new GmailVerificationCodeReader({
      wake: async () => ({ view, release: vi.fn() }),
    });

    await expect(reader.read(ACCOUNT, THREAD_HEX, [THREAD_HEX])).resolves.toEqual({
      code: null,
      reason: 'unavailable',
      routed: true,
    });
  });
});

describe('VerificationCodeFallback', () => {
  const result = (
    code: string | null,
    reason: GmailVerificationCodeReadResult['reason'],
    routed = false,
  ) => ({
    code,
    reason,
    routed,
  });

  it('caches a found code so the message does not wake Gmail again', async () => {
    const read = vi.fn().mockResolvedValue(result('123456', 'found'));
    const fallback = new VerificationCodeFallback({ read });

    await expect(fallback.lookup(ACCOUNT, THREAD_HEX, [THREAD_HEX])).resolves.toBe('123456');
    await expect(fallback.lookup(ACCOUNT, THREAD_HEX, [THREAD_HEX])).resolves.toBe('123456');
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('caches a miss for its TTL and retries after it expires', async () => {
    let now = 1000;
    const read = vi.fn().mockResolvedValue(result(null, 'no-code'));
    const fallback = new VerificationCodeFallback({ read, now: () => now });

    await fallback.lookup(ACCOUNT, THREAD_HEX, [THREAD_HEX]);
    await fallback.lookup(ACCOUNT, THREAD_HEX, [THREAD_HEX]);
    expect(read).toHaveBeenCalledTimes(1);

    now += OTP_NEGATIVE_CACHE_MS + 1;
    await fallback.lookup(ACCOUNT, THREAD_HEX, [THREAD_HEX]);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('does not cache an unreadable view so the next attempt can retry', async () => {
    const read = vi.fn().mockResolvedValue(result(null, 'unavailable'));
    const fallback = new VerificationCodeFallback({ read });

    await fallback.lookup(ACCOUNT, THREAD_HEX, [THREAD_HEX]);
    await fallback.lookup(ACCOUNT, THREAD_HEX, [THREAD_HEX]);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('joins two callers asking for the same message into one lookup', async () => {
    let resolve: (value: GmailVerificationCodeReadResult) => void = () => {};
    const read = vi.fn(
      () =>
        new Promise<GmailVerificationCodeReadResult>((r) => {
          resolve = r;
        }),
    );
    const fallback = new VerificationCodeFallback({ read });

    const first = fallback.lookup(ACCOUNT, THREAD_HEX, [THREAD_HEX]);
    const second = fallback.lookup(ACCOUNT, THREAD_HEX, [THREAD_HEX]);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    resolve(result('654321', 'found'));
    await expect(Promise.all([first, second])).resolves.toEqual(['654321', '654321']);
  });

  it('runs lookups for different messages one after another', async () => {
    let active = 0;
    let maxActive = 0;
    const releases: Array<(value: GmailVerificationCodeReadResult) => void> = [];
    const read = vi.fn(() => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      return new Promise<GmailVerificationCodeReadResult>((resolve) => {
        releases.push((value) => {
          active -= 1;
          resolve(value);
        });
      });
    });
    const fallback = new VerificationCodeFallback({ read });

    const first = fallback.lookup(ACCOUNT, 'thread-a', ['thread-a']);
    const second = fallback.lookup(ACCOUNT, 'thread-b', ['thread-b']);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    expect(read).toHaveBeenCalledTimes(1);
    releases[0](result('111111', 'found'));
    await first;
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    releases[1](result('222222', 'found'));
    await expect(second).resolves.toBe('222222');
    expect(maxActive).toBe(1);
  });
});
