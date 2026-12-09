import * as path from 'node:path';
import {
  NativeToolbarManager,
  type NativeToolbarAddon,
  type ActionHandler,
} from '@magic-apps/core';
import { createLogger } from '@magic-apps/core/logger';

const log = createLogger('NativeAddon');

export type { ActionHandler };

export interface MagicalNativeAddon extends NativeToolbarAddon {
  updateDockDate?: (day: number, month: string, dayOfWeek?: string) => void;
  updateDockSvg?: (svgXml: string) => void;
  setDockBadge?: (badge: string | null) => void;
  updateInvites?: (json: string) => void;
  hasApplicationForUrl?: (url: string) => boolean;
  reloadWidgets?: () => void;
  /** App Group container path, creating the container. Null if not entitled. */
  groupContainerPath?: (groupId: string) => string | null;
  /** The App Group this build is entitled for, from its signature. Null when unsigned. */
  appGroupIdentifier?: () => string | null;
  /** Base64 of the 32-byte local cache key, created on first use. Null when unsigned. */
  localCacheKey?: () => string | null;
  requestNotificationAuthorization?: () => Promise<boolean>;
  notificationAuthorizationStatus?: () => Promise<string>;
  sidebarAttach?: (handle: Buffer) => void;
  sidebarSetVisible?: (visible: boolean, animated: boolean) => number | undefined;
  sidebarUpdateData?: (json: string) => void;
  sidebarSetViewMode?: (mode: string, anchorDate?: string, firstWeekday?: number) => void;
  sidebarSetTransparency?: (transparent: boolean, isDark: boolean) => void;
  /**
   * Tray events, as the method the popover raised and its params as JSON text.
   *
   * The status item is drawn by this process, so its events arrive here as callbacks.
   */
  setTrayCallback?: (callback: (method: string, paramsJson: string) => void) => void;
  trayCreate?: () => void;
  trayUpdate?: (json: string) => void;
  trayDestroy?: () => void;
  sidebarSetScrollPosition?: (
    hour: number,
    hourHeight: number,
    gridTop?: number,
    gridHeight?: number,
    cardTop?: number,
  ) => void;
}

export type NativeAddon = MagicalNativeAddon;

export const toolbarManager = new NativeToolbarManager<MagicalNativeAddon>({
  addonPaths: [
    path.resolve(__dirname, '../native/build/Release/magical_addon.node'),
    path.resolve(__dirname, '../../native/build/Release/magical_addon.node'),
    path.resolve(process.resourcesPath || '', 'magical_addon.node'),
  ],
  dylibPaths: [
    path.resolve(__dirname, '../native/.build/debug/libMagicalNative.dylib'),
    path.resolve(__dirname, '../../native/.build/debug/libMagicalNative.dylib'),
    path.resolve(__dirname, '../native/.build/release/libMagicalNative.dylib'),
    path.resolve(__dirname, '../../native/.build/release/libMagicalNative.dylib'),
    path.resolve(process.resourcesPath || '', 'libMagicalNative.dylib'),
  ],
  logPrefix: '[MagicalToolbar]',
  logger: createLogger('NativeToolbar'),
});

export function loadAddon(): MagicalNativeAddon {
  return toolbarManager.loadAddon();
}

export function loadedAddon(): MagicalNativeAddon | null {
  return toolbarManager.loadedAddon();
}

export function setActionHandler(handler: ActionHandler): void {
  toolbarManager.setActionHandler(handler);
}

type TrayEventHandler = (method: string, params: Record<string, unknown>) => void;

let trayHandler: TrayEventHandler | null = null;

function trayAddon(): MagicalNativeAddon | null {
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
  if (!addon?.setTrayCallback || !addon.trayCreate || !addon.trayUpdate || !addon.trayDestroy) {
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
