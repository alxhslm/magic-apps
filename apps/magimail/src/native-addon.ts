import * as path from 'node:path';
import {
  NativeToolbarManager,
  closeAppLog,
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
  /**
   * Base64 of the key sealing `widget-cache.json`, from the keychain access
   * group the widget extension also reaches. Null when this build has no group.
   */
  localCacheSharedKey?: () => string | null;
  /** Whether this build carries a keychain access group, so it can seal that file. */
  localCacheSharedKeyAvailable?: () => boolean;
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
  /**
   * The App Intents extension's distributed notification, which Node cannot observe.
   *
   * It carries nothing: the callback says the filter file may have changed.
   */
  setFocusCallback?: (callback: () => void) => void;
  focusWatch?: (notificationName: string) => void;
  /**
   * The Settings window's events: the edits it posts and the account actions it raises.
   *
   * The window is an `NSWindow` in this process, so its events arrive here as callbacks.
   */
  setSettingsCallback?: (callback: (method: string, paramsJson: string) => void) => void;
  settingsShow?: (json: string) => void;
  settingsUpdate?: (json: string) => void;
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
  loggerForCategory: createLogger,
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

type SurfaceEventHandler = (method: string, params: Record<string, unknown>) => void;

let trayHandler: SurfaceEventHandler | null = null;
let settingsHandler: SurfaceEventHandler | null = null;

function trayAddon(): MagimailNativeAddon | null {
  try {
    return loadAddon();
  } catch (error) {
    // The addon raises the reason it refused: a missing `.node`, a missing dylib, or a symbol
    // the dylib does not export. Swallowing it left the surfaces simply absent with nothing
    // saying which of the three it was.
    log.warn(`The native addon will not load: ${String(error)}`);
    return null;
  }
}

/** Wraps a JSON-text callback as the `(method, params)` pair both surfaces use. */
function decodeEvent(
  handler: SurfaceEventHandler | null,
): (method: string, paramsJson: string) => void {
  return (method, paramsJson) => {
    let params: Record<string, unknown> = {};
    try {
      params = paramsJson ? (JSON.parse(paramsJson) as Record<string, unknown>) : {};
    } catch {
      log.warn(`Unparseable params on ${method}`);
    }
    handler?.(method, params);
  };
}

/**
 * Creates the status item in this process, or says why it could not.
 *
 * False when the addon will not load, which the caller logs.
 */
export function showTray(onEvent: SurfaceEventHandler): boolean {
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
    addon.setTrayCallback(decodeEvent(trayHandler));
  }

  addon.trayCreate();
  return true;
}

/**
 * Registers the Settings window's event handler, or says why it could not.
 *
 * False when the addon will not load, which the caller logs: without it the window
 * cannot be drawn at all.
 */
export function setSettingsEventHandler(onEvent: SurfaceEventHandler): boolean {
  const addon = trayAddon();
  if (!addon?.setSettingsCallback || !addon.settingsShow || !addon.settingsUpdate) {
    return false;
  }

  if (settingsHandler && settingsHandler !== onEvent) {
    log.warn('A settings event handler is already registered; keeping the first');
  }
  if (!settingsHandler) {
    settingsHandler = onEvent;
    addon.setSettingsCallback(decodeEvent(settingsHandler));
  }

  return true;
}

/** Opens the Settings window, with the state it renders from. */
export function showSettings(payload: unknown): boolean {
  const addon = loadedAddon();
  if (!addon?.settingsShow) {
    log.warn('No native addon, so the Settings window cannot open');
    return false;
  }
  addon.settingsShow(JSON.stringify(payload));
  return true;
}

/** Pushes state to the Settings window, which holds the last push and nothing else. */
export function pushSettings(payload: unknown): boolean {
  const addon = loadedAddon();
  if (!addon?.settingsUpdate) return false;
  addon.settingsUpdate(JSON.stringify(payload));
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

/** The addon's Focus notification functions, for `watchFocusFilterNotification`. */
export function focusNotificationSource(): MagimailNativeAddon | null {
  // Shares `trayAddon` so a dylib that refuses to load says why once, rather than twice in
  // two different words.
  return trayAddon();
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

/**
 * The 32-byte key sealing `widget-cache.json`, shared with the widget extension.
 *
 * Null when this build carries no keychain access group, which is every build
 * without an Apple-issued provisioning profile. The snapshot is written
 * plaintext in that case, so the widget still renders.
 */
export function localCacheSharedKey(): Buffer | null {
  try {
    const base64 = loadAddon().localCacheSharedKey?.();
    return base64 ? Buffer.from(base64, 'base64') : null;
  } catch {
    return null;
  }
}

/**
 * Whether this build carries a keychain access group, and can therefore seal the
 * widget snapshot rather than writing it in the clear.
 */
export function localCacheSharedKeyAvailable(): boolean {
  try {
    return loadAddon().localCacheSharedKeyAvailable?.() === true;
  } catch {
    return false;
  }
}

/**
 * Closes the dylib's log sink on quit; see `closeAppLog`.
 */
export function closeNativeLog(): void {
  const addon = loadedAddon();
  if (!addon) return;
  closeAppLog(addon, { logger: log, logPrefix: '[MagimailToolbar]' });
}
