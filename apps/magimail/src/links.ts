import {
  openExternalUrl as coreOpenExternalUrl,
  type AccountConfig,
  type OpenExternalUrlOptions,
} from '@magic-apps/core';
import { createLogger, redactUrl } from '@magic-apps/core/logger';
import { hasApplicationForUrl } from './native-handlers.js';
import type { AppSettings } from './settings-store.js';

export { unwrapRedirectors, toNativeMeetingUrl } from '@magic-apps/core';

const log = createLogger('Links');

/** The slice of the settings store the link gate needs, injected so tests can supply their own. */
export interface LinksSettingsStore {
  loadSettings: () => Pick<AppSettings, 'openLinksIn' | 'alwaysJoinInBrowser'>;
}

let settingsStore: LinksSettingsStore | null = null;

/** Wires the real settings store; called once from `main.ts` before the first click. */
export function setLinksSettingsStore(store: LinksSettingsStore): void {
  settingsStore = store;
}

/**
 * Dispatches an external URL for an account.
 *
 * Shared click gate used by window opens and in-app navigation in Gmail.
 * Redirector wrappers are unwrapped first. Meeting URLs (Zoom, Teams)
 * are rewritten to their native schemes and fall back to the web URL when no
 * client is installed.
 */
export async function openExternalUrl(
  rawUrl: string,
  accountOrOptions?: AccountConfig | OpenExternalUrlOptions,
): Promise<void> {
  const settings = settingsStore?.loadSettings();

  const account =
    accountOrOptions && 'id' in accountOrOptions ? accountOrOptions : accountOrOptions?.account;

  const browser =
    accountOrOptions && 'browser' in accountOrOptions && accountOrOptions.browser
      ? accountOrOptions.browser
      : (settings?.openLinksIn ?? 'system');

  try {
    await coreOpenExternalUrl(rawUrl, {
      browser,
      account,
      hasApplicationForUrl,
      rewriteUrl: settings?.alwaysJoinInBrowser ? (url) => url : undefined,
    });
  } catch (err) {
    log.error('Could not open external link:', redactUrl(rawUrl), err);
  }
}
