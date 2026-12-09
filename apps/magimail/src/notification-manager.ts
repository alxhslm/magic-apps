import * as fs from 'node:fs';
import * as path from 'node:path';
import { clipboard } from 'electron';
import { postNotification } from '@magic-apps/core/notifications';
import { loadSettings } from './settings-store.js';
import { type AtomMessage } from './atom-poller.js';
import { createLogger } from '@magic-apps/core/logger';
import { extractVerificationCode } from './verification-code.js';
import { uiString } from './strings.js';
import { isAccountMutedByFocus } from './focus-filter-manager.js';
import {
  getNotificationAuthorizationStatus,
  requestNotificationAuthorization,
} from './native-addon.js';
import { sendToHelper } from './swift-helper.js';

const log = createLogger('Notifications');

export interface NotificationAction {
  accountId: string;
  messageId: string;
  action?: 'archive' | 'trash' | 'markRead' | 'open' | 'copyCode';
  code?: string;
}

export type NotificationClickCallback = (action: NotificationAction) => void;
export type NotificationActionCallback = (action: NotificationAction) => void;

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

/** Asks for notification permission at launch, before the first arrival. */
export function prepareNotifications(): void {
  void requestNotificationAuthorization();
}

const CATEGORY_ICONS = new Map<string, string | null>();

/**
 * Process new messages from a poll result and post native banners.
 */
export function dispatchNotifications(accountId: string, newMessages: AtomMessage[]): void {
  if (newMessages.length === 0) return;

  if (isAccountMutedByFocus(accountId)) {
    log.info(`${newMessages.length} banner(s) suppressed; ${accountId} is muted by a Focus`);
    return;
  }

  const settings = loadSettings();

  // Senders, subjects and snippets are mail content and stay out of the log.
  // How many banners were asked for, and for which account, is the diagnosis.
  log.info(`Posting ${newMessages.length} banner(s) for ${accountId}`);

  let suppressedByLevel = 0;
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
    const code = extracted?.code;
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
      id: `magimail.${msg.id}`,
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

/**
 * Handles the helper's request for the permission status.
 *
 * Returns whether the event was ours, so the caller can go on trying other handlers.
 */
export function handleNotificationEvent(method: string, _params: Record<string, unknown>): boolean {
  if (method !== 'notify.permission.get') return false;
  void refreshNotificationAuthorization();
  return true;
}

/** Pushes the current permission to the Settings window. */
export async function refreshNotificationAuthorization(): Promise<void> {
  const status = await getNotificationAuthorizationStatus();
  await sendToHelper('notify.permission', { status });
}
