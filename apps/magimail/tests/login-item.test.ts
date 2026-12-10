import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { app } from 'electron';
import { isOpenAtLogin, applyLaunchAtLogin, reconcileLaunchAtLogin } from '../src/login-item.js';

vi.mock('electron', async () => {
  const { makeElectronStub } = await import('./native-stubs.js');
  const electron = makeElectronStub();
  vi.mocked(electron.app.getPath).mockReturnValue('/tmp/magimail-test-userdata');
  return electron;
});

function osSays(openAtLogin: boolean) {
  vi.mocked(app.getLoginItemSettings).mockReturnValue({
    openAtLogin,
  } as ReturnType<typeof app.getLoginItemSettings>);
}

// The store is a parameter of reconcileLaunchAtLogin, so the fake is passed in rather
// than stubbing the module.
let storedLaunchAtLogin = false;
const settingsStore = {
  loadSettings: () => ({ launchAtLogin: storedLaunchAtLogin }),
  saveSetting: vi.fn(),
};

function storedSays(launchAtLogin: boolean) {
  storedLaunchAtLogin = launchAtLogin;
}

/**
 * Every function under test is gated on macOS, so the platform has to be pinned
 * rather than inherited — CI runs these on Linux, where an unpinned suite would
 * exercise nothing but the early returns.
 */
function pretendPlatform(platform: NodeJS.Platform) {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
}

describe('Launch at login', () => {
  const originalPlatform = process.platform;

  beforeEach(() => {
    vi.clearAllMocks();
    pretendPlatform('darwin');
  });

  afterEach(() => {
    pretendPlatform(originalPlatform);
  });

  it('reports the current macOS login item state', () => {
    osSays(true);
    expect(isOpenAtLogin()).toBe(true);

    osSays(false);
    expect(isOpenAtLogin()).toBe(false);
  });

  it('registers the login item when enabled', () => {
    applyLaunchAtLogin(true);
    expect(app.setLoginItemSettings).toHaveBeenCalledWith({ openAtLogin: true });
  });

  it('removes the login item when disabled', () => {
    applyLaunchAtLogin(false);
    expect(app.setLoginItemSettings).toHaveBeenCalledWith({ openAtLogin: false });
  });

  it('leaves the login item alone off macOS, where there is none', () => {
    pretendPlatform('linux');
    storedSays(true);
    osSays(true);

    expect(isOpenAtLogin()).toBe(false);
    applyLaunchAtLogin(true);
    expect(reconcileLaunchAtLogin(settingsStore)).toBe(false);

    expect(app.setLoginItemSettings).not.toHaveBeenCalled();
    expect(settingsStore.saveSetting).not.toHaveBeenCalled();
  });

  describe('startup reconciliation', () => {
    it('leaves the setting alone when it already matches the OS', () => {
      storedSays(true);
      osSays(true);

      expect(reconcileLaunchAtLogin(settingsStore)).toBe(true);
      expect(settingsStore.saveSetting).not.toHaveBeenCalled();
    });

    it('adopts the OS value when the user removed the login item externally', () => {
      // The case this exists for: turned on in Preferences, then removed in
      // System Settings › General › Login Items.
      storedSays(true);
      osSays(false);

      expect(reconcileLaunchAtLogin(settingsStore)).toBe(false);
      expect(settingsStore.saveSetting).toHaveBeenCalledWith('launchAtLogin', false);
    });

    it('adopts the OS value when the login item was added externally', () => {
      storedSays(false);
      osSays(true);

      expect(reconcileLaunchAtLogin(settingsStore)).toBe(true);
      expect(settingsStore.saveSetting).toHaveBeenCalledWith('launchAtLogin', true);
    });

    it('never writes the stored value back to the OS', () => {
      // Pushing our value down would silently re-add a login item the user had
      // just removed, on every launch.
      storedSays(true);
      osSays(false);

      reconcileLaunchAtLogin(settingsStore);
      expect(app.setLoginItemSettings).not.toHaveBeenCalled();
    });
  });
});
