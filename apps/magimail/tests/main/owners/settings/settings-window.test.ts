import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';

import * as addon from '../../../../src/main/native/native-addon.js';

const showSettings = vi.mocked(addon.showSettings);
const pushSettings = vi.mocked(addon.pushSettings);

vi.mock('electron', async () => {
  const { makeElectronStub } = await import('../../../native-stubs.js');
  const electron = makeElectronStub();
  electron.app.getVersion = () => '1.2.3';
  return electron;
});
vi.mock('../../../../src/main/native/native-addon.js', async () => {
  const { makeAddonStub } = await import('../../../native-stubs.js');
  return makeAddonStub();
});
vi.mock('../../../../src/main/owners/settings/settings-store.js', () => ({
  loadSettings: () => ({ theme: 'system' }),
}));
vi.mock('../../../../src/main/owners/default-client/default-client.js', () => ({
  isDefaultReader: () => true,
  setDefaultClientManager: () => {},
}));

const { openSettingsWindow, pushDefaultReaderState } =
  await import('../../../../src/main/owners/settings/settings.js');

/**
 * The payload crosses into Swift as JSON, and nothing type-checks across that boundary. A
 * key renamed on one side and not the other is silent: the window opens on the wrong pane,
 * or with the toggle showing a value the app does not act on.
 */

beforeEach(() => {
  showSettings.mockClear();
  pushSettings.mockClear();
});

describe('openSettingsWindow', () => {
  it('carries the requested pane to the window', () => {
    openSettingsWindow('notifications');

    expect(showSettings.mock.calls[0]?.[0]).toMatchObject({ pane: 'notifications' });
  });

  it('asks for no particular pane when none was given', () => {
    openSettingsWindow();

    expect((showSettings.mock.calls[0]?.[0] as { pane?: string }).pane).toBeUndefined();
  });

  it('carries whether Magimail holds the mailto: claim', () => {
    openSettingsWindow();

    // Not a stored setting: it is Electron's answer, pushed with the rest so the row has it
    // when the window opens rather than after another round trip.
    expect(showSettings.mock.calls[0]?.[0]).toMatchObject({
      settings: { handlesDefaultReader: true },
    });
  });

  it('is read under the same key on the Swift side', () => {
    const bridge = readFileSync(
      path.resolve(__dirname, '../../../../native/addon/Sources/SettingsBridge.swift'),
      'utf8',
    );

    expect(bridge).toContain('params["pane"]');
  });
});

describe('pushDefaultReaderState', () => {
  it('sends only the claim, so the push cannot overwrite a toggle', () => {
    pushDefaultReaderState();

    expect(pushSettings.mock.calls[0]?.[0]).toEqual({
      settings: { handlesDefaultReader: true },
    });
  });

  it('is read under the same key on the Swift side', () => {
    const model = readFileSync(
      path.resolve(__dirname, '../../../../native/ui/Sources/MagimailSwift/SettingsModel.swift'),
      'utf8',
    );

    expect(model).toContain('dict["handlesDefaultReader"]');
  });
});
