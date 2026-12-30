import type { AccountId } from '@magic-apps/core';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { clipboard } from 'electron';
import { postNotification } from '@magic-apps/core/notifications';
import { bannerNotificationId, trackDeliveredBanners } from './delivered-banners.js';
import type { AppSettings } from './settings-store.js';
import { type AtomMessage } from './atom-poller.js';
import { createLogger } from '@magic-apps/core/logger';
import { extractVerificationCode, looksLikeVerificationEmail } from './verification-code.js';
import { OTP_CARD_WAIT_MS } from './gmail-verification-code.js';
import { uiString } from './strings.js';
import { isAccountMutedByFocus } from './focus-filter-manager.js';

const log = createLogger('Notifications');

export interface NotificationAction {
  accountId: AccountId;
  messageId: string;
  action?: 'archive' | 'trash' | 'markRead' | 'open' | 'copyCode';
  code?: string;
}

export type NotificationClickCallback = (action: NotificationAction) => void;
export type NotificationActionCallback = (action: NotificationAction) => void;

/** How long a verification-looking banner waits for Gmail's displayed code. */
export const NOTIFICATION_CODE_WAIT_MS = OTP_CARD_WAIT_MS;

export interface VerificationCodeFallback {
  resolveCode: (
    accountId: AccountId,
    message: AtomMessage,
    timeoutMs: number,
  ) => Promise<string | null>;
  /** Checked again before a held banner posts, so a message read meanwhile is skipped. */
  isStillUnread?: (accountId: AccountId, message: AtomMessage) => boolean;
}

let verificationCodeFallback: VerificationCodeFallback | null = null;

/** Wired once at startup; tests set a stub or null. */
export function setVerificationCodeFallback(fallback: VerificationCodeFallback | null): void {
  verificationCodeFallback = fallback;
}

/** The settings notification dispatch reads. */
export interface NotificationSettingsStore {
  loadSettings: () => Pick<AppSettings, 'notifications' | 'menuBarVerificationCodes'>;
}

let settingsStore: NotificationSettingsStore | null = null;

/** Set once at startup, before the first poll. */
export function setNotificationSettingsStore(store: NotificationSettingsStore): void {
  settingsStore = store;
}

let onClickCallback: NotificationClickCallback | null = null;
let onActionCallback: NotificationActionCallback | null = null;

export function setNotificationClickHandler(callback: NotificationClickCallback): void {
  onClickCallback = callback;
}

export function setNotificationActionHandler(callback: NotificationActionCallback): void {
  onActionCallback = callback;
}

/** Set of dispatched message IDs to avoid duplicates. */
const dispatchedIds = new Set<string>();

const CATEGORY_ICONS = new Map<string, string | null>();

/** Wait no longer than `ms` for a promise, resolving to null on timeout or rejection. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: T | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), ms);
    (timer as { unref?: () => void }).unref?.();
    promise.then(
      (value) => finish(value),
      () => finish(null),
    );
  });
}

/**
 * Process new messages from a poll result and post native banners.
 *
 * A message whose verification code is in its subject or snippet posts at once.
 * One that only looks like a verification email waits for Gmail's displayed code
 * up to the timeout, then posts once with whatever that lookup found.
 */
export function dispatchNotifications(
  accountId: AccountId,
  newMessages: AtomMessage[],
): Promise<void> {
  if (newMessages.length === 0) return Promise.resolve();

  if (isAccountMutedByFocus(accountId)) {
    log.info(`${newMessages.length} banner(s) suppressed; ${accountId} is muted by a Focus`);
    return Promise.resolve();
  }

  const settings = settingsStore?.loadSettings();
  if (!settings) {
    log.warn(`${newMessages.length} banner(s) dropped; no settings store is wired`);
    return Promise.resolve();
  }

  // Senders, subjects and snippets are mail content and stay out of the log.
  // How many banners were asked for, and for which account, is the diagnosis.
  log.info(`Posting ${newMessages.length} banner(s) for ${accountId}`);

  let suppressedByLevel = 0;
  const held: Promise<void>[] = [];
  for (const msg of newMessages) {
    if (dispatchedIds.has(msg.id)) continue;
    dispatchedIds.add(msg.id);

    // Resolved in the main process from Gmail's category sub-feeds, the
    // only side that can see them.
    const category = msg.category ?? 'primary';
    const level = settings.notifications[category] ?? 'loud';

    // Skip badge-only and off. Counted rather than logged per message:
    // a busy inbox on "badge" would otherwise fill the file on its own.
    if (level === 'off' || level === 'badge') {
      suppressedByLevel += 1;
      continue;
    }

    const extracted = settings.menuBarVerificationCodes
      ? extractVerificationCode(msg.subject, msg.snippet, msg.from)
      : null;
    const fastCode = extracted?.code ?? null;
    const fallback = verificationCodeFallback;
    const shouldLookup =
      !fastCode &&
      settings.menuBarVerificationCodes &&
      fallback !== null &&
      looksLikeVerificationEmail(msg.subject, msg.snippet);
    if (shouldLookup && fallback) {
      held.push(postHeldBanner(accountId, msg, category, level, fallback));
      continue;
    }

    postBanner(accountId, msg, category, level, fastCode);
  }

  if (suppressedByLevel > 0) {
    log.info(
      `${suppressedByLevel} of ${newMessages.length} banner(s) held back by their category level`,
    );
  }

  if (dispatchedIds.size > 1000) {
    const sorted = Array.from(dispatchedIds);
    dispatchedIds.clear();
    for (const id of sorted.slice(-1000)) dispatchedIds.add(id);
  }

  return held.length > 0 ? Promise.all(held).then(() => undefined) : Promise.resolve();
}

function postBanner(
  accountId: AccountId,
  msg: AtomMessage,
  category: string,
  level: string,
  code: string | null,
): void {
  const verification = Boolean(code);
  const openId = msg.threadId || msg.id;
  const actions = verification
    ? [
        { text: uiString('notification.action.copyCode'), kind: 'copyCode' },
        { text: uiString('notification.action.markRead'), kind: 'markRead' },
        { text: uiString('notification.action.archive'), kind: 'archive' },
      ]
    : [
        { text: uiString('notification.action.archive'), kind: 'archive' },
        { text: uiString('notification.action.markRead'), kind: 'markRead' },
        { text: uiString('notification.action.delete'), kind: 'trash' },
      ];

  const icon = categoryIcon(category);
  postNotification({
    id: bannerNotificationId(msg.id),
    title: parseSenderName(msg.from),
    ...(msg.snippet
      ? { subtitle: msg.subject || uiString('notification.noSubject'), body: msg.snippet }
      : { body: msg.subject || uiString('notification.noSubject') }),
    groupId: `magimail.category.${category}`,
    silent: level !== 'loud',
    ...(icon ? { icon } : {}),
    actions,
    onClick: () => {
      log.info(`Received banner click: account=${accountId} message=${openId}`);
      onClickCallback?.({ accountId, messageId: openId, action: 'open' });
    },
    onAction: (kind) => {
      if (kind === 'copyCode' && code) clipboard.writeText(code);
      log.info(`Received banner action: account=${accountId} message=${openId} action=${kind}`);
      onActionCallback?.({
        accountId,
        messageId: openId,
        action: kind as NotificationAction['action'],
        ...(kind === 'copyCode' && code ? { code } : {}),
      });
    },
  });
  // Recorded as each banner posts, so an earlier one stays tracked if a later post
  // fails. A banner held back by its category level or a Focus was never posted.
  trackDeliveredBanners(accountId, [msg]);
}

function postHeldBanner(
  accountId: AccountId,
  msg: AtomMessage,
  category: string,
  level: string,
  fallback: VerificationCodeFallback,
): Promise<void> {
  log.info(`Holding verification banner for ${accountId} while Gmail's code is read`);
  let lookup: Promise<string | null>;
  try {
    lookup = fallback.resolveCode(accountId, msg, NOTIFICATION_CODE_WAIT_MS);
  } catch {
    lookup = Promise.resolve(null);
  }
  return withTimeout(lookup, NOTIFICATION_CODE_WAIT_MS).then((code) => {
    if (fallback.isStillUnread && !fallback.isStillUnread(accountId, msg)) {
      log.info(`Dropped held banner for ${accountId}: the message is no longer unread`);
      return;
    }
    log.info(`Held banner for ${accountId} resolved: ${code ? 'code found' : 'no code'}`);
    try {
      postBanner(accountId, msg, category, level, code);
    } catch (err) {
      log.error('Could not post held verification banner:', err);
    }
  });
}

/** The category glyph, or null when the build has no artwork for it. */
function categoryIcon(category: string): string | null {
  const cached = CATEGORY_ICONS.get(category);
  if (cached !== undefined) return cached;

  const candidates = [
    path.resolve(__dirname, '../build/category-icons', `${category}.png`),
    path.resolve(process.resourcesPath || '', 'category-icons', `${category}.png`),
  ];
  const found = candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
  CATEGORY_ICONS.set(category, found);
  return found;
}

export function parseSenderName(from: string): string {
  if (!from) return uiString('notification.unknownSender');
  const match = /^"?([^"<]+)"?\s*</.exec(from);
  return match ? match[1].trim() : from.trim();
}
