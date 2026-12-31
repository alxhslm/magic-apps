import { vi } from 'vitest';
import type { ActionHandler } from '../src/main/native/native-addon.js';

/**
 * Shared stubs for the native boundary: each factory returns the whole mocked
 * module, whose spies a test reaches through the imported module with
 * `vi.mocked`. The factory is imported inside the `vi.mock` factory because
 * that is the hoisting-safe way to call it.
 */

type AddonModule = typeof import('../src/main/native/native-addon.js');

function makeAddonObject() {
  return {
    init: vi.fn(),
    attach: vi.fn(),
    detach: vi.fn(),
    updateAccounts: vi.fn(),
    updateLabels: vi.fn(),
    runCustomization: vi.fn(),
    setItemEnabled: vi.fn(),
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
    setSettingsCallback: vi.fn(),
    settingsShow: vi.fn(),
    settingsUpdate: vi.fn(),
    setDateLock: vi.fn(),
    updateDockDate: vi.fn(),
    updateDockSvg: vi.fn(),
    setDockBadge: vi.fn(),
    updateInvites: vi.fn(),
  };
}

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
    setSettingsEventHandler: vi.fn(() => true),
    showSettings: vi.fn(),
    pushSettings: vi.fn(),
    localCacheKey: vi.fn(() => null),
    ...overrides,
  } as unknown as AddonModule;
}

type WidgetsModule = typeof import('../src/main/native/native-widgets.js');

export function makeWidgetsStub(
  overrides: Partial<Record<keyof WidgetsModule, unknown>> = {},
): WidgetsModule {
  return {
    reloadNativeWidgets: vi.fn(),
    appGroupContainerPath: vi.fn(() => null),
    ...overrides,
  } as unknown as WidgetsModule;
}

/**
 * The Electron and logger boundaries are the same shape in every package, so
 * they share one implementation rather than a copy per app.
 */
export { makeElectronStub, makeLoggerStub, makeWebContentsStub } from '@magic-apps/core/testing';
export type {
  ElectronStub,
  ElectronStubOverrides,
  ViewStub,
  WebContentsStub,
  WindowStub,
} from '@magic-apps/core/testing';
