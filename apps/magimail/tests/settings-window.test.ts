import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';

import * as helper from '../src/swift-helper.js';

const sendToHelper = vi.mocked(helper.sendToHelper);

vi.mock('electron', async () => {
  const { makeElectronStub } = await import('./native-stubs.js');
  const electron = makeElectronStub();
  electron.app.getVersion = () => '1.2.3';
  return electron;
});
vi.mock('../src/swift-helper.js', async () => {
  const { makeHelperStub } = await import('./native-stubs.js');
  return makeHelperStub();
});
vi.mock('../src/settings-store.js', () => ({ loadSettings: () => ({ theme: 'system' }) }));
vi.mock('../src/default-client.js', () => ({
  isDefaultReader: () => true,
  setDefaultClientManager: () => {},
}));

const { openSettingsWindow, pushDefaultReaderState } = await import('../src/settings.js');

/**
 * The pane crosses into Swift as a bare string in the RPC payload. Dropping it
 * is silent: the window still opens, on the wrong pane, and every caller that
 * asked for a particular one gets the default.
 */

beforeEach(() => sendToHelper.mockClear());

describe('openSettingsWindow', () => {
  it('carries the requested pane to the helper', () => {
    openSettingsWindow('notifications');

    const [method, payload] = sendToHelper.mock.calls[0]!;
    expect(method).toBe('settings.show');
    expect(payload?.pane).toBe('notifications');
  });

  it('asks for no particular pane when none was given', () => {
    openSettingsWindow();

    expect(sendToHelper.mock.calls[0]?.[1]?.pane).toBeUndefined();
  });

  it('carries whether Magimail holds the mailto: claim', () => {
    openSettingsWindow();

    // Not a stored setting: it is Electron's answer, pushed with the rest so the row has it
    // when the window opens rather than after another round trip.
    expect(sendToHelper.mock.calls[0]?.[1]?.settings).toMatchObject({ handlesDefaultReader: true });
  });

  it('is read under the same key on the Swift side', () => {
    const helper = readFileSync(
      path.resolve(__dirname, '../swift/Sources/MagimailHelper/main.swift'),
      'utf8',
    );

    // Nothing type-checks across the RPC boundary; rename it freely, but
    // rename it on both sides.
    expect(helper).toContain('params["pane"]');
  });
});

describe('pushDefaultReaderState', () => {
  it('sends only the claim, so the push cannot overwrite a toggle', () => {
    pushDefaultReaderState();

    const [method, payload] = sendToHelper.mock.calls[0]!;
    expect(method).toBe('settings.update');
    expect(payload?.settings).toEqual({ handlesDefaultReader: true });
  });

  it('is read under the same key on the Swift side', () => {
    const helper = readFileSync(
      path.resolve(__dirname, '../swift/Sources/MagimailHelperLib/SettingsModel.swift'),
      'utf8',
    );

    expect(helper).toContain('dict["handlesDefaultReader"]');
  });
});
