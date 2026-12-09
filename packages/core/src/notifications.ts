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
  onClose?: () => void;
}

const live = new Map<string, Notification>();

/** Posts one banner. The id is what `withdraw` uses to take it back. */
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
    options.onClose?.();
  });

  live.set(options.id, notification);
  notification.show();
}

/** Takes back delivered banners by their ids. */
export function withdrawNotifications(ids: string[]): void {
  if (ids.length === 0) return;
  Notification.remove(ids);
  for (const id of ids) live.delete(id);
}

/** Takes back every banner this app has delivered. */
export function clearAllNotifications(): void {
  Notification.removeAll();
  live.clear();
}
