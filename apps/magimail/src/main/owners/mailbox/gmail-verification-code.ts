import type { AccountId } from '@magic-apps/core';
import { DOM_DRIVE_PREAMBLE } from '@magic-apps/core';
import { createLogger } from '@magic-apps/core/logger';
import type { WebContentsView } from 'electron';
import {
  isShowingThread,
  restorePreviousRoute,
  routeToThread,
} from '../../thread-actions/navigation.js';
import { toThreadReference } from '../../thread-actions/sync-driver.js';
import { normalizeDisplayedVerificationCode } from '../../../lib/verification-code.js';
import { clickThreadControl } from '../../thread-actions/dom-driver.js';

/** Gmail's own OTP card. The suffix names the card kind, not a localised label. */
export const GMAIL_OTP_CARD_SELECTOR = '[data-card-id$=":otp"]';

/** The single deadline for a whole Gmail code lookup, including rendering the thread. */
export const OTP_CARD_WAIT_MS = 10_000;

const log = createLogger('GmailVerificationCode');

/** How long a negative result stops the same message waking Gmail again. */
export const OTP_NEGATIVE_CACHE_MS = 5 * 60 * 1000;

const MAX_CACHE_ENTRIES = 200;

export interface GmailVerificationCodeReadResult {
  code: string | null;
  /**
   * `found` is a code; `no-code` means Gmail was read and showed none; `unavailable`
   * means the view could not be read, so the caller should not cache a miss.
   */
  reason: 'found' | 'no-code' | 'unavailable';
  /** Whether this read routed an account view to the thread, which marks it read in Gmail. */
  routed: boolean;
  /** Gmail's own legacy thread id from the open thread, for a correct mark-unread write. */
  gmailThreadId?: string;
  /** The card's `msg-f:` message reference, when one was read. */
  messageRef?: string;
  /** Whether the reader already restored unread through Gmail's own control. */
  unreadRestored?: boolean;
}

/** The wake contract shared with the triage DOM driver. */
export interface GmailVerificationCodeHost {
  wake: (
    accountId: AccountId,
    options?: { initialUrl?: string },
  ) => Promise<{ view: WebContentsView; release: () => void } | undefined>;
}

/** Turns message/thread ids into the `msg-f:` references Gmail puts on the card. */
export function expectedOtpMessageRefs(ids: readonly (string | undefined)[]): string[] {
  const refs = new Set<string>();
  for (const id of ids) {
    if (!id) continue;
    const converted = toThreadReference(id);
    if (converted) refs.add(converted.msgRef);
  }
  return [...refs];
}

/** Picks the displayed code out of the card's accessible names. */
export function pickDisplayedVerificationCode(labels: readonly string[]): string | null {
  for (const label of labels) {
    const code = normalizeDisplayedVerificationCode(label);
    if (code) return code;
  }
  return null;
}

/**
 * Script that reads Gmail's own OTP card without clicking Copy code.
 *
 * The card is identified by the authored `data-card-id` suffix, and the displayed
 * code is read from its accessible name. The button beside it is never activated,
 * so the clipboard is untouched and the wording of the button is irrelevant.
 */
export function buildOtpCodeReadScript(expectedRefs: readonly string[], timeoutMs: number): string {
  const timeout = Math.max(0, Math.round(timeoutMs));
  return `
    ${DOM_DRIVE_PREAMBLE}
    (async () => {
      const refs = ${JSON.stringify(expectedRefs)};
      const isVisible = (node) =>
        typeof node.checkVisibility === 'function'
          ? node.checkVisibility()
          : node.offsetParent !== null ||
            (node.offsetWidth || 0) > 0 ||
            (node.offsetHeight || 0) > 0;
      const isCodeLabel = (label) => {
        const compact = label.replace(/[\\s\\u200B-\\u200D\\uFEFF\\u00AD\\u034F]/g, '');
        if (/^[0-9]{4,8}$/.test(compact)) return true;
        if (/^[A-Z]{1,3}-[0-9]{4,8}$/i.test(compact)) return true;
        return (
          compact.length >= 5 &&
          compact.length <= 8 &&
          /^[A-Z0-9]+$/i.test(compact) &&
          /[0-9]/.test(compact) &&
          /[A-Za-z]/.test(compact)
        );
      };
      let cardRef = null;
      const readLabels = () => {
        const allCards = Array.from(
          document.querySelectorAll(${JSON.stringify(GMAIL_OTP_CARD_SELECTOR)}),
        );
        let cards = allCards;
        if (refs.length > 0) {
          cards = allCards.filter((card) => {
            const id = card.getAttribute('data-card-id') || '';
            return refs.some((ref) => id.includes(':' + ref + ':otp'));
          });
        } else if (allCards.length !== 1) {
          // With no message reference, one card is unambiguous; more than one is not.
          cards = [];
        }
        if (cards.length === 0) return null;
        const visible = cards.filter(isVisible);
        const pool = visible.length > 0 ? visible : cards;
        // A card can have a wrapper carrying the same id without the code label,
        // so scan from the newest card back for the node that actually holds it.
        for (let i = pool.length - 1; i >= 0; i--) {
          const labels = Array.from(pool[i].querySelectorAll('[aria-label]'))
            .map((el) => (el.getAttribute('aria-label') || '').trim())
            .filter((label) => label && isCodeLabel(label));
          if (labels.length > 0) {
            const id = pool[i].getAttribute('data-card-id') || '';
            const matched = refs.find((ref) => id.includes(':' + ref + ':otp'));
            const decimal = id.match(/:msg-f:(\\d+):otp$/);
            cardRef = matched || (decimal ? 'msg-f:' + decimal[1] : null);
            return labels;
          }
        }
        return null;
      };
      const legacyThreadId = () => {
        const heading = document.querySelector('h2[data-thread-perm-id]');
        const direct = heading && heading.getAttribute('data-legacy-thread-id');
        if (direct) return direct;
        const el = document.querySelector('[data-legacy-thread-id]');
        return (el && el.getAttribute('data-legacy-thread-id')) || '';
      };
      const result = (status, labels) => {
        const threadLegacy = legacyThreadId();
        return {
          status,
          labels,
          ...(threadLegacy ? { threadLegacy } : {}),
          ...(cardRef ? { cardRef } : {}),
        };
      };

      const immediate = readLabels();
      if (immediate) return result('found', immediate);
      if (${timeout} <= 0) return result('none', []);

      const found = await waitUntil(readLabels, {
        quietMs: 0,
        timeoutMs: ${timeout},
        label: 'gmail-otp-code',
      });
      if (found) return result('found', found);
      return result('timeout', []);
    })()
  `;
}

/** Reads Gmail's displayed verification code from an account's own view. */
export class GmailVerificationCodeReader {
  constructor(private readonly host: GmailVerificationCodeHost) {}

  public async read(
    accountId: AccountId,
    threadId: string,
    messageIds: readonly string[],
    timeoutMs = OTP_CARD_WAIT_MS,
    options: { restoreUnread?: boolean } = {},
  ): Promise<GmailVerificationCodeReadResult> {
    const startedAt = Date.now();
    const deadline = startedAt + Math.max(0, timeoutMs);
    const remaining = () => Math.max(0, deadline - Date.now());
    const done = (result: GmailVerificationCodeReadResult): GmailVerificationCodeReadResult => {
      const message =
        `Gmail verification code lookup for ${accountId}: ${result.reason} ` +
        `routed=${result.routed} elapsed=${Date.now() - startedAt}ms`;
      if (result.reason === 'unavailable') log.warn(message);
      else log.info(message);
      return result;
    };
    const expectedRefs = expectedOtpMessageRefs([...messageIds, threadId]);
    let woken: { view: WebContentsView; release: () => void } | undefined;
    let wakeTimer: ReturnType<typeof setTimeout> | undefined;
    // No forced thread URL: the reader routes and restores itself, so a woken
    // background view returns to the route it remembered rather than staying here.
    const wakePromise = this.host.wake(accountId);
    try {
      woken = await Promise.race([
        wakePromise,
        new Promise<undefined>((resolve) => {
          wakeTimer = setTimeout(() => resolve(undefined), remaining());
          (wakeTimer as { unref?: () => void }).unref?.();
        }),
      ]);
    } catch {
      if (wakeTimer) clearTimeout(wakeTimer);
      return done({ code: null, reason: 'unavailable', routed: false });
    }
    if (wakeTimer) clearTimeout(wakeTimer);
    if (!woken) {
      // If the deadline beat the wake, release any view that arrives later.
      wakePromise.then((late) => late?.release()).catch(() => {});
      return done({ code: null, reason: 'unavailable', routed: false });
    }

    const { view, release } = woken;
    try {
      // A card in the current view needs no route, and handles a card Gmail lays
      // out above the list as well as one in an already-open thread.
      if (expectedRefs.length > 0) {
        const current = await this.readLabels(view, expectedRefs, 0);
        const currentCode =
          current?.status === 'found' ? pickDisplayedVerificationCode(current.labels) : null;
        if (currentCode) {
          return done({ code: currentCode, reason: 'found', routed: false });
        }
      }

      const showing = await isShowingThread(view, threadId);
      let routed = false;
      if (!showing) {
        routed = await routeToThread(view, threadId, remaining());
        if (!routed) {
          await restorePreviousRoute(view, threadId);
          return done({ code: null, reason: 'unavailable', routed: false });
        }
      }

      try {
        const cardTimeout = remaining();
        const result =
          cardTimeout > 0 ? await this.readLabels(view, expectedRefs, cardTimeout) : null;
        let unreadRestored = false;
        if (routed && options.restoreUnread) {
          unreadRestored = await clickThreadControl(view, 'markUnread');
          log.info(
            `Gmail mark unread after code read for ${accountId}: ${unreadRestored ? 'confirmed' : 'failed'}`,
          );
        }
        const restoredFlag = unreadRestored ? { unreadRestored: true } : {};
        if (result === null) {
          return done({ code: null, reason: 'unavailable', routed, ...restoredFlag });
        }
        const refs = {
          ...(result.threadLegacy ? { gmailThreadId: result.threadLegacy } : {}),
          ...(result.cardRef ? { messageRef: result.cardRef } : {}),
          ...restoredFlag,
        };
        if (result.status === 'timeout') {
          log.warn(`Gmail verification code card not found for ${accountId} before the deadline`);
          return done({ code: null, reason: 'no-code', routed, ...refs });
        }
        if (result.status === 'none' || result.labels.length === 0) {
          return done({ code: null, reason: 'no-code', routed, ...refs });
        }
        const code = pickDisplayedVerificationCode(result.labels);
        return done(
          code
            ? { code, reason: 'found', routed, ...refs }
            : { code: null, reason: 'no-code', routed, ...refs },
        );
      } finally {
        if (!showing) await restorePreviousRoute(view, threadId);
      }
    } finally {
      release();
    }
  }

  private async readLabels(
    view: WebContentsView,
    expectedRefs: readonly string[],
    timeoutMs: number,
  ): Promise<{
    status: 'found' | 'none' | 'timeout';
    labels: string[];
    threadLegacy?: string;
    cardRef?: string;
  } | null> {
    try {
      const raw = await view.webContents.executeJavaScript(
        buildOtpCodeReadScript(expectedRefs, timeoutMs),
      );
      if (!raw || typeof raw !== 'object') return null;
      const payload = raw as {
        status?: unknown;
        labels?: unknown;
        threadLegacy?: unknown;
        cardRef?: unknown;
      };
      if (payload.status !== 'found' && payload.status !== 'none' && payload.status !== 'timeout') {
        return null;
      }
      const labels = Array.isArray(payload.labels)
        ? payload.labels.filter((value): value is string => typeof value === 'string')
        : [];
      return {
        status: payload.status,
        labels,
        ...(typeof payload.threadLegacy === 'string' && payload.threadLegacy
          ? { threadLegacy: payload.threadLegacy }
          : {}),
        ...(typeof payload.cardRef === 'string' && payload.cardRef
          ? { cardRef: payload.cardRef }
          : {}),
      };
    } catch {
      return null;
    }
  }
}

export interface VerificationCodeFallbackOptions {
  /** Reads Gmail's displayed code; tests override it. */
  read?: (
    accountId: AccountId,
    threadId: string,
    messageIds: readonly string[],
    timeoutMs: number,
  ) => Promise<GmailVerificationCodeReadResult>;
  now?: () => number;
  negativeTtlMs?: number;
  maxEntries?: number;
}

/**
 * On-demand Gmail code lookups with a per-message cache and one view route at a time.
 *
 * A code found for a message never changes, so it is kept. A message Gmail shows no
 * card for is kept as a miss for a few minutes, so polls do not wake the account
 * again and again for the same mail. A view that could not be read is not cached.
 */
export class VerificationCodeFallback {
  private readonly read: NonNullable<VerificationCodeFallbackOptions['read']>;
  private readonly now: () => number;
  private readonly negativeTtlMs: number;
  private readonly maxEntries: number;
  private readonly cache = new Map<string, { code: string | null; expiresAt: number }>();
  private readonly inFlight = new Map<string, Promise<string | null>>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: VerificationCodeFallbackOptions = {}) {
    this.now = options.now ?? Date.now;
    this.negativeTtlMs = options.negativeTtlMs ?? OTP_NEGATIVE_CACHE_MS;
    this.maxEntries = options.maxEntries ?? MAX_CACHE_ENTRIES;
    this.read =
      options.read ?? (async () => ({ code: null, reason: 'unavailable', routed: false }));
  }

  public lookup(
    accountId: AccountId,
    threadId: string,
    messageIds: readonly string[],
    timeoutMs = OTP_CARD_WAIT_MS,
  ): Promise<string | null> {
    const ids = [...new Set(messageIds.filter((id): id is string => Boolean(id)))];
    const key = `${threadId}|${ids.join(',')}`;
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > this.now()) return Promise.resolve(cached.code);

    const pending = this.inFlight.get(key);
    if (pending) return pending;

    const run = this.enqueue(async () => {
      const result = await this.read(accountId, threadId, ids, timeoutMs);
      this.remember(key, result);
      return result.code;
    });
    const tracked = run
      .catch(() => null)
      .then((code) => {
        if (this.inFlight.get(key) === tracked) this.inFlight.delete(key);
        return code;
      });
    this.inFlight.set(key, tracked);
    return tracked;
  }

  private remember(key: string, result: GmailVerificationCodeReadResult): void {
    if (result.reason === 'unavailable') return;
    const expiresAt =
      result.code === null ? this.now() + this.negativeTtlMs : Number.POSITIVE_INFINITY;
    this.cache.set(key, { code: result.code, expiresAt });
    if (this.cache.size > this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
