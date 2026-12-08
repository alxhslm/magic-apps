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
  hasApplicationForUrl?: (url: string) => boolean;
  /**
   * Tray events, as the method the popover raised and its params as JSON text.
   *
   * The status item is drawn by this process, so its events arrive here rather than over
   * the helper's pipe.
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
 * The item has no helper to fall back to: it is created here so macOS attributes it to
 * the app, which is what menu bar managers key their layout on. An addon that will not
 * load means no item, and the caller logs that.
 *
 * The event callback is registered once. `restoreTray` calls this again after the app
 * rebuilds the tray, and a second registration would leave the first callback unreachable.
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

export function pushTrayMessages(payload: unknown): boolean {
  const addon = trayAddon();
  if (!addon?.trayMessages) return false;
  addon.trayMessages(JSON.stringify(payload));
  return true;
}

export function pushTrayVerificationCode(payload: unknown): boolean {
  const addon = trayAddon();
  if (!addon?.trayVerificationCode) return false;
  addon.trayVerificationCode(JSON.stringify(payload));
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
