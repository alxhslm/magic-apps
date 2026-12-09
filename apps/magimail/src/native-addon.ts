import * as path from 'node:path';
import {
  NativeToolbarManager,
  type NativeToolbarAddon,
  type ActionHandler,
} from '@magic-apps/core';
import { createLogger } from '@magic-apps/core/logger';

const log = createLogger('NativeAddon');

export type { ActionHandler };

/**
 * The in-process native addon for Magimail.
 *
 * One N-API binary (`magimail_addon.node`) over one Swift dylib
 * (`libMagimailNative.dylib`), loaded into the Electron main process.
 */
export interface MagimailNativeAddon extends NativeToolbarAddon {
  setShareUrl(url: string): void;
  dropFiles(nativeWindowHandle: Buffer, filePaths: string[]): void;
  showSharingPicker(nativeWindowHandle: Buffer, items: string[], onFinished?: () => void): void;
  reloadWidgets(): void;
  /** App Group container path, creating the container. Null if not entitled. */
  groupContainerPath(groupId: string): string | null;
  /** The App Group this build is entitled for, from its signature. Null when unsigned. */
  appGroupIdentifier(): string | null;
  /** Base64 of the 32-byte local cache key, created on first use. Null when unsigned. */
  localCacheKey(): string | null;
  requestNotificationAuthorization?: () => Promise<boolean>;
  notificationAuthorizationStatus?: () => Promise<string>;
  hasApplicationForUrl?: (url: string) => boolean;
  /**
   * Tray events, as the method the popover raised and its params as JSON text.
   *
   * The status item is drawn by this process, so its events arrive here as callbacks.
   */
  setTrayCallback?: (callback: (method: string, paramsJson: string) => void) => void;
  trayCreate?: () => void;
  trayUpdate?: (json: string) => void;
  trayMessages?: (json: string) => void;
  trayVerificationCode?: (json: string) => void;
  trayDestroy?: () => void;
}

export type NativeAddon = MagimailNativeAddon;

export const toolbarManager = new NativeToolbarManager<MagimailNativeAddon>({
  addonPaths: [
    path.resolve(__dirname, '../native/build/Release/magimail_addon.node'),
    path.resolve(__dirname, '../../native/build/Release/magimail_addon.node'),
    path.resolve(process.resourcesPath || '', 'magimail_addon.node'),
  ],
  dylibPaths: [
    path.resolve(__dirname, '../native/.build/debug/libMagimailNative.dylib'),
    path.resolve(__dirname, '../../native/.build/debug/libMagimailNative.dylib'),
    path.resolve(__dirname, '../native/.build/release/libMagimailNative.dylib'),
    path.resolve(__dirname, '../../native/.build/release/libMagimailNative.dylib'),
    path.resolve(process.resourcesPath || '', 'libMagimailNative.dylib'),
  ],
  logPrefix: '[MagimailToolbar]',
  logger: createLogger('NativeToolbar'),
});

export function loadAddon(): MagimailNativeAddon {
  return toolbarManager.loadAddon();
}

export function loadedAddon(): MagimailNativeAddon | null {
  return toolbarManager.loadedAddon();
}

export function setActionHandler(handler: ActionHandler): void {
  toolbarManager.setActionHandler(handler);
}

type TrayEventHandler = (method: string, params: Record<string, unknown>) => void;

let trayHandler: TrayEventHandler | null = null;

function trayAddon(): MagimailNativeAddon | null {
  try {
    return loadAddon();
  } catch {
    return null;
  }
}

/**
 * Creates the status item in this process, or says why it could not.
 *
 * False when the addon will not load, which the caller logs.
 */
export function showTray(onEvent: TrayEventHandler): boolean {
  const addon = trayAddon();
  if (
    !addon?.setTrayCallback ||
    !addon.trayCreate ||
    !addon.trayUpdate ||
    !addon.trayMessages ||
    !addon.trayVerificationCode ||
    !addon.trayDestroy
  ) {
    return false;
  }

  if (trayHandler && trayHandler !== onEvent) {
    log.warn('A tray event handler is already registered; keeping the first');
  }
  if (!trayHandler) {
    trayHandler = onEvent;
    addon.setTrayCallback((method, paramsJson) => {
      let params: Record<string, unknown> = {};
      try {
        params = paramsJson ? (JSON.parse(paramsJson) as Record<string, unknown>) : {};
      } catch {
        log.warn(`Unparseable params on ${method}`);
      }
      trayHandler?.(method, params);
    });
  }

  addon.trayCreate();
  return true;
}

export function pushTray(payload: unknown): void {
  loadedAddon()?.trayUpdate?.(JSON.stringify(payload));
}

export function pushTrayMessages(payload: unknown): void {
  loadedAddon()?.trayMessages?.(JSON.stringify(payload));
}

export function pushTrayVerificationCode(payload: unknown): void {
  loadedAddon()?.trayVerificationCode?.(JSON.stringify(payload));
}

export function hideTray(): void {
  loadedAddon()?.trayDestroy?.();
}

/**
 * The 32-byte key the local cache files are encrypted under, from the keychain.
 *
 * Null when the keychain will not answer. Callers fail closed on null rather
 * than writing the files in the clear.
 */
export function localCacheKey(): Buffer | null {
  try {
    const base64 = loadAddon().localCacheKey?.();
    return base64 ? Buffer.from(base64, 'base64') : null;
  } catch {
    return null;
  }
}

/** Asks macOS for notification permission, returning what the user chose. */
export async function requestNotificationAuthorization(): Promise<boolean> {
  try {
    const addon = loadAddon();
    if (!addon.requestNotificationAuthorization) return true;
    return await addon.requestNotificationAuthorization();
  } catch {
    return true;
  }
}

/** The app's current notification authorization, for the Settings row. */
export async function getNotificationAuthorizationStatus(): Promise<string> {
  try {
    const addon = loadAddon();
    if (!addon.notificationAuthorizationStatus) return 'unknown';
    return await addon.notificationAuthorizationStatus();
  } catch {
    return 'unknown';
  }
}
