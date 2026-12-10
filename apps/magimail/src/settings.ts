import { app } from 'electron';
import { getAllChromiumProfiles, getDefaultBrowser, SUPPORTED_BROWSERS } from '@magic-apps/core';
import { createLogger } from '@magic-apps/core/logger';
import { sendToHelper } from './swift-helper.js';
import { loadSettings } from './settings-store.js';
import { isDefaultReader } from './default-client.js';

/** Every browser we can launch ourselves, which is not the same as one we have profiles for. */
const CHOOSABLE_BROWSERS = SUPPORTED_BROWSERS.filter((b) => b.id !== 'system').map((b) => ({
  id: b.id,
  name: b.name,
  bundleId: b.bundleId ?? '',
  isChromium: b.isChromium === true,
}));

const log = createLogger('Settings');

export function openSettingsWindow(pane?: string, accounts?: unknown[]): void {
  const settings = loadSettings();
  log.info(`Opening the settings window, pane=${pane ?? 'default'}`);
  sendToHelper('settings.show', {
    pane,
    // `handlesDefaultReader` is not a stored setting: it is Electron's answer to a question the
    // Settings window cannot ask itself, carried in the same push.
    settings: { ...settings, handlesDefaultReader: isDefaultReader() },
    accounts: accounts ?? [],
    browserProfiles: getAllChromiumProfiles(),
    defaultBrowser: getDefaultBrowser(),
    browsers: CHOOSABLE_BROWSERS,
    appVersion: app.getVersion(),
  });
}

/** Pushes the claim state to an open Settings window, after a claim changed it. */
export function pushDefaultReaderState(): void {
  sendToHelper('settings.update', {
    settings: { handlesDefaultReader: isDefaultReader() },
  });
}
