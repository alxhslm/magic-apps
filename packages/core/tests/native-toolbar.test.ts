import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import {
  NativeToolbarManager,
  SHARED_TOOLBAR_LABEL_KEYS,
  SHARED_TOOLBAR_TEMPLATE_KEYS,
  closeAppLog,
  sharedToolbarLabels,
  wireAppLog,
} from '../src/native-toolbar.js';

describe('SHARED_TOOLBAR_LABEL_KEYS', () => {
  it('names the plain strings both toolbars carry, because AppNative reads them', () => {
    expect([...SHARED_TOOLBAR_LABEL_KEYS]).toEqual([
      'toolbar.search',
      'toolbar.signInRequired',
      'toolbar.addAccount',
      'toolbar.account.unknown',
    ]);
  });

  it('names the placeholder templates the account switcher fills natively', () => {
    expect([...SHARED_TOOLBAR_TEMPLATE_KEYS]).toEqual([
      'toolbar.account.noUnread',
      'toolbar.account.oneUnread',
      'toolbar.account.unread',
      'toolbar.account.signInRequired',
    ]);
  });
});

describe('sharedToolbarLabels', () => {
  it('resolves plain strings through the translator and templates raw', () => {
    const uiString = (key: string): string =>
      ({
        'toolbar.search': 'Search',
        'toolbar.signInRequired': 'Sign in required',
        'toolbar.addAccount': 'Add Account',
        'toolbar.account.unknown': 'Unknown',
      })[key] ?? `missing ${key}`;
    const uiStringTemplate = (key: string): string =>
      ({
        'toolbar.account.noUnread': '{name} — no unread{shortcut}',
        'toolbar.account.oneUnread': '{name} — 1 unread{shortcut}',
        'toolbar.account.unread': '{name} — {count} unread{shortcut}',
        'toolbar.account.signInRequired': '{name} — Sign in required{shortcut}',
      })[key] ?? `missing ${key}`;

    expect(sharedToolbarLabels(uiString, uiStringTemplate)).toEqual({
      'toolbar.search': 'Search',
      'toolbar.signInRequired': 'Sign in required',
      'toolbar.addAccount': 'Add Account',
      'toolbar.account.unknown': 'Unknown',
      'toolbar.account.noUnread': '{name} — no unread{shortcut}',
      'toolbar.account.oneUnread': '{name} — 1 unread{shortcut}',
      'toolbar.account.unread': '{name} — {count} unread{shortcut}',
      'toolbar.account.signInRequired': '{name} — Sign in required{shortcut}',
    });
  });
});

describe('NativeToolbarManager.updateLabels', () => {
  it('sends the labels under the envelope the addon parses', () => {
    const manager = new NativeToolbarManager({ addonPaths: [], dylibPaths: [] });
    const updateLabels = vi.fn();
    // The addon is normally set by `loadAddon`; the test wants the envelope only.
    (manager as unknown as { addon: { updateLabels: typeof updateLabels } }).addon = {
      updateLabels,
    };

    manager.updateLabels({ 'toolbar.search': 'Search' });

    expect(updateLabels).toHaveBeenCalledWith('{"labels":{"toolbar.search":"Search"}}');
  });

  it('does nothing when the addon has not loaded', () => {
    const manager = new NativeToolbarManager({ addonPaths: [], dylibPaths: [] });
    expect(() => manager.updateLabels({ 'toolbar.search': 'Search' })).not.toThrow();
  });
});

describe('wireAppLog', () => {
  type Sink = (level: string, category: string, message: string) => void;

  /** An addon that keeps the sink, so the test can emit a line as Swift would. */
  function recordingAddon() {
    let sink: Sink | undefined;
    return {
      addon: {
        setLogSink: (fn: Sink) => {
          sink = fn;
        },
      },
      emit: (level: string, category: string, message: string) => sink?.(level, category, message),
    };
  }

  const silent = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

  it('writes each line at its own level, in the logger the category names', () => {
    const tray = silent();
    const settings = silent();
    const { addon, emit } = recordingAddon();
    wireAppLog(addon, {
      loggerForCategory: (category) => (category === 'Tray' ? tray : settings),
    });

    emit('I', 'Tray', 'Popover opened');
    emit('W', 'Settings', 'Unknown key');
    emit('E', 'Settings', 'Window failed');

    expect(tray.info).toHaveBeenCalledWith('Popover opened');
    expect(settings.warn).toHaveBeenCalledWith('Unknown key');
    expect(settings.error).toHaveBeenCalledWith('Window failed');
    expect(tray.error).not.toHaveBeenCalled();
  });

  it('falls back to the manager log when no factory is given', () => {
    const logger = silent();
    const { addon, emit } = recordingAddon();
    wireAppLog(addon, { logger });

    emit('E', 'Tray', 'Status item failed');

    expect(logger.error).toHaveBeenCalledWith('Status item failed');
  });

  it('says so when the addon has no sink, rather than failing to load', () => {
    const logger = silent();
    expect(() => wireAppLog({}, { logger, logPrefix: '[MagimailToolbar]' })).not.toThrow();
    expect(logger.warn).toHaveBeenCalledWith(
      "[MagimailToolbar] this addon exposes no log sink; the dylib's lines stay on OSLog",
    );
  });

  it('warns rather than throwing when the dylib refuses the sink', () => {
    const logger = silent();
    wireAppLog(
      {
        setLogSink: () => {
          throw new Error('The toolbar dylib exports no app_log_set_sink');
        },
      },
      { logger, logPrefix: '[MagimailToolbar]' },
    );

    expect(logger.warn).toHaveBeenCalledWith(
      "[MagimailToolbar] the dylib's diagnostics will not reach this log:",
      expect.any(Error),
    );
  });
});

describe('NativeToolbarManager.loadAddon', () => {
  /** A stand-in `.node` that records the sink it is handed. */
  function fakeAddon(): {
    addonPath: string;
    calls: () => number;
    sink: () => unknown;
    closed: () => boolean;
  } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'magic-toolbar-'));
    const addonPath = path.join(dir, 'addon.cjs');
    fs.writeFileSync(
      addonPath,
      `
      const state = (globalThis.__magicToolbar = { calls: 0, sink: undefined, closed: false });
      module.exports = {
        init() {},
        attach() {},
        detach() {},
        updateAccounts() {},
        runCustomization() {},
        setItemEnabled() {},
        setLogSink(fn) {
          state.calls += 1;
          state.sink = fn;
        },
        closeLogSink() {
          state.closed = true;
        },
      };
      `,
    );
    const state = () =>
      (
        globalThis as unknown as {
          __magicToolbar: { calls: number; sink: unknown; closed: boolean };
        }
      ).__magicToolbar;
    return {
      addonPath,
      calls: () => state().calls,
      sink: () => state().sink,
      closed: () => state().closed,
    };
  }

  it('wires the dylib log sink, once, however often the addon is loaded', () => {
    const { addonPath, calls, sink, closed } = fakeAddon();
    const manager = new NativeToolbarManager({ addonPaths: [addonPath], dylibPaths: [addonPath] });

    manager.loadAddon();
    const addon = manager.loadAddon();
    closeAppLog(addon, { logger: console });

    expect(calls()).toBe(1);
    expect(typeof sink()).toBe('function');
    expect(closed()).toBe(true);
  });
});

describe('closeAppLog', () => {
  it('closes the sink once the surfaces have torn down', () => {
    const closeLogSink = vi.fn();
    closeAppLog({ closeLogSink }, { logger: console });

    expect(closeLogSink).toHaveBeenCalledTimes(1);
  });

  it('does nothing when the addon has no close, rather than failing the quit', () => {
    expect(() => closeAppLog({}, { logger: console })).not.toThrow();
  });

  it('warns rather than throwing, so the app still quits', () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const err = new Error('handle already released');
    closeAppLog(
      {
        closeLogSink: () => {
          throw err;
        },
      },
      { logger, logPrefix: '[MagimailToolbar]' },
    );

    expect(logger.warn).toHaveBeenCalledWith(
      '[MagimailToolbar] the log sink did not close cleanly:',
      err,
    );
  });
});
