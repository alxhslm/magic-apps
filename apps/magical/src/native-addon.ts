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
  sidebarAttach?: (handle: Buffer) => void;
  sidebarSetVisible?: (visible: boolean, animated: boolean) => number | undefined;
  sidebarUpdateData?: (json: string) => void;
  sidebarSetViewMode?: (mode: string, anchorDate?: string, firstWeekday?: number) => void;
  sidebarSetTransparency?: (transparent: boolean, isDark: boolean) => void;
  /**
   * Tray events, as the method the popover raised and its params as JSON text.
   *
   * The status item is drawn by this process, so its events arrive here rather than over
   * the helper's pipe.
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
 * The item has no helper to fall back to: it is created here so macOS attributes it to
 * the app, which is what menu bar managers key their layout on. An addon that will not
 * load means no item, and the caller logs that.
 *
 * The event callback is registered once. `restoreTray` calls this again after a rebuild,
 * and a second registration would leave the first callback unreachable.
 */
export function showTray(onEvent: TrayEventHandler): boolean {
  const addon = trayAddon();
  if (!addon?.setTrayCallback || !addon.trayCreate || !addon.trayUpdate || !addon.trayDestroy) {
    return false;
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

export function pushTray(payload: unknown): boolean {
  const addon = trayAddon();
  if (!addon?.trayUpdate) return false;
  addon.trayUpdate(JSON.stringify(payload));
  return true;
}

export function hideTray(): void {
  trayAddon()?.trayDestroy?.();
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
