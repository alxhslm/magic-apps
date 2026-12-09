/**
 * The addon calls that ask macOS for notification permission and read the answer.
 *
 * Both apps load their own addon, so this takes the loader rather than importing one.
 */

export interface NotificationAuthorizationAddon {
  requestNotificationAuthorization?: () => Promise<boolean>;
  notificationAuthorizationStatus?: () => Promise<string>;
}

export async function requestNotificationAuthorization(
  loadAddon: () => NotificationAuthorizationAddon,
): Promise<boolean> {
  try {
    const addon = loadAddon();
    if (!addon.requestNotificationAuthorization) return true;
    return await addon.requestNotificationAuthorization();
  } catch {
    return true;
  }
}

export async function getNotificationAuthorizationStatus(
  loadAddon: () => NotificationAuthorizationAddon,
): Promise<string> {
  try {
    const addon = loadAddon();
    if (!addon.notificationAuthorizationStatus) return 'unknown';
    return await addon.notificationAuthorizationStatus();
  } catch {
    return 'unknown';
  }
}
