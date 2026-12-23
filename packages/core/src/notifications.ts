import { Notification } from 'electron';

/**
 * The Electron half of a native banner.
 *
 * Each app supplies the content and the action vocabulary; this module owns the
 * `Notification` object, its event wiring and the reference that keeps it alive while its
 * banner is on screen. See `docs/shared/notifications.md`.
 */

export interface NotificationActionSpec {
  text: string;
  kind: string;
}

export interface PostNotificationOptions {
  id: string;
  title: string;
  subtitle?: string;
  body?: string;
  groupId?: string;
  silent?: boolean;
  icon?: string;
  actions?: NotificationActionSpec[];
  onClick?: () => void;
  onAction?: (kind: string) => void;
}

const live = new Map<string, Notification>();

/** Triggers Electron's authorization request before the first banner. */
export function prepareNotifications(): void {
  Notification.isSupported();
}

/** Posts one banner. */
export function postNotification(options: PostNotificationOptions): void {
  const notification = new Notification({
    id: options.id,
    title: options.title,
    ...(options.subtitle ? { subtitle: options.subtitle } : {}),
    ...(options.body ? { body: options.body } : {}),
    ...(options.groupId ? { groupId: options.groupId } : {}),
    ...(options.silent ? { silent: true } : {}),
    ...(options.icon ? { icon: options.icon } : {}),
    ...(options.actions?.length
      ? {
          actions: options.actions.map((action) => ({
            type: 'button' as const,
            text: action.text,
          })),
        }
      : {}),
  });

  notification.on('click', () => options.onClick?.());
  notification.on('action', (event) => {
    const index = (event as Electron.Event & { actionIndex?: number }).actionIndex ?? -1;
    const action = options.actions?.[index];
    if (action) options.onAction?.(action.kind);
  });
  notification.on('close', () => {
    if (live.get(options.id) === notification) live.delete(options.id);
  });

  live.set(options.id, notification);
  notification.show();
}

/** Takes back one or more delivered banners by their notification ids. */
export function withdrawNotifications(ids: string | readonly string[]): void {
  const list = typeof ids === 'string' ? [ids] : [...ids];
  if (list.length === 0) return;
  Notification.remove(list);
  for (const id of list) live.delete(id);
}

/** Takes back every banner this app has delivered. */
export function clearAllNotifications(): void {
  Notification.removeAll();
  live.clear();
}
