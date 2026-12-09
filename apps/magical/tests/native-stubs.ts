import { vi } from 'vitest';
import type { ActionHandler } from '../src/native-addon.js';

/**
 * Stubs for the native boundary, shared by every suite that sits above it.
 *
 * Each factory returns the full shape of one main-process module, so a suite
 * stubs the whole boundary and overrides only the members its scenario touches.
 * A method the addon or helper gains appears here once, and every suite sees
 * it, instead of each copy growing it by hand.
 *
 * Use from a test file, hoisting-safe because the factory is imported inside
 * the mock factory:
 *
 * ```ts
 * vi.mock('../src/native-addon.js', async () => {
 *   const { makeAddonStub } = await import('./native-stubs.js');
 *   return makeAddonStub();
 * });
 * ```
 *
 * Reach the spies through the mocked module itself, with `vi.mocked`:
 *
 * ```ts
 * import * as nativeAddon from '../src/native-addon.js';
 * const addon = nativeAddon.loadAddon();
 * vi.mocked(addon.hasApplicationForUrl).mockReturnValue(false);
 * ```
 */

type AddonModule = typeof import('../src/native-addon.js');

/** One addon object, every member of `MagicalNativeAddon` a spy. */
function makeAddonObject() {
  return {
    // NativeToolbarAddon
    init: vi.fn(),
    attach: vi.fn(),
    detach: vi.fn(),
    updateAccounts: vi.fn(),
    updateLabels: vi.fn(),
    runCustomization: vi.fn(),
    setItemEnabled: vi.fn(),
    // App-specific members, returning the no-op answers a missing native
    // feature would: no group, no keychain key, no other mail client.
    hasApplicationForUrl: vi.fn(() => true),
    reloadWidgets: vi.fn(),
    groupContainerPath: vi.fn(() => null),
    appGroupIdentifier: vi.fn(() => null),
    localCacheKey: vi.fn(() => null),
    sidebarAttach: vi.fn(),
    sidebarSetVisible: vi.fn(),
    sidebarUpdateData: vi.fn(),
    sidebarSetViewMode: vi.fn(),
    sidebarSetTransparency: vi.fn(),
    sidebarSetScrollPosition: vi.fn(),
    setTrayCallback: vi.fn(),
    trayCreate: vi.fn(),
    trayUpdate: vi.fn(),
    trayDestroy: vi.fn(),
    updateDockDate: vi.fn(),
    updateDockSvg: vi.fn(),
    setDockBadge: vi.fn(),
    updateInvites: vi.fn(),
  };
}

/** The `../src/native-addon.js` module, every export a spy. */
export function makeAddonStub(
  overrides: Partial<Record<keyof AddonModule, unknown>> = {},
): AddonModule {
  const addon = makeAddonObject();
  return {
    loadAddon: vi.fn(() => addon),
    loadedAddon: vi.fn(() => addon),
    setActionHandler: vi.fn((_handler: ActionHandler) => undefined),
    toolbarManager: {
      updateLabels: vi.fn(),
      attach: vi.fn(),
      detach: vi.fn(),
      setActionHandler: vi.fn(),
      loadAddon: vi.fn(),
    },
    showTray: vi.fn(() => true),
    pushTray: vi.fn(),
    hideTray: vi.fn(),
    localCacheKey: vi.fn(() => null),
    ...overrides,
  } as unknown as AddonModule;
}

type HelperModule = typeof import('../src/swift-helper.js');

/**
 * The `../src/swift-helper.js` module, every export a spy, defaulting to a
 * helper that is not running and cannot be reached.
 */
export function makeHelperStub(
  overrides: Partial<Record<keyof HelperModule, unknown>> = {},
): HelperModule {
  return {
    isHelperAvailable: vi.fn(() => false),
    spawnHelper: vi.fn(() => false),
    sendToHelper: vi.fn(() => Promise.resolve(undefined)),
    onHelperEvent: vi.fn(),
    onHelperSpawned: vi.fn(),
    killHelper: vi.fn(),
    isHelperRunning: vi.fn(() => false),
    getHelperPid: vi.fn(() => null),
    ...overrides,
  } as unknown as HelperModule;
}

type WidgetsModule = typeof import('../src/native-widgets.js');

/** The `../src/native-widgets.js` module, every export a spy. */
export function makeWidgetsStub(
  overrides: Partial<Record<keyof WidgetsModule, unknown>> = {},
): WidgetsModule {
  return {
    reloadNativeWidgets: vi.fn(),
    appGroupContainerPath: vi.fn(() => null),
    ...overrides,
  } as unknown as WidgetsModule;
}
