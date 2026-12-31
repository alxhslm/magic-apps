import { openExternalUrl, unwrapRedirectors } from '../platform/links.js';
import type { AccountConfig } from '@magic-apps/core';
import { BrowserWindow } from 'electron';
import { GMAIL_COMPOSE_URL } from '../../lib/constants.js';
import { createComposeWindowOptions, createThreadWindowOptions } from '../../lib/window.js';
import { getHideSidebarCss } from '../../lib/css.js';
import { injectGmailStyles } from './inject-gmail-styles.js';
import type { AppSettings } from '../owners/settings/settings-store.js';

const openComposeWindows = new Set<BrowserWindow>();

/** The settings the compose and thread pop-outs read. */
export interface ComposeSettingsStore {
  loadSettings: () => Pick<
    AppSettings,
    'openLinksIn' | 'alwaysJoinInBrowser' | 'hidePromotionAds' | 'hideSidebar'
  >;
}

export function openDetachedComposeWindow(
  preloadPath: string,
  partitionName: string,
  /** The account list, so a pop-out's links open in its own account's browser profile. */
  accounts: AccountConfig[],
  settingsStore: ComposeSettingsStore,
  draftUrl?: string,
  themeManager?: import('../owners/theme/theme-manager.js').ThemeManager,
): BrowserWindow {
  const options = createComposeWindowOptions({
    preloadPath,
    partitionName,
  });

  const composeWin = new BrowserWindow(options);
  openComposeWindows.add(composeWin);

  composeWin.once('ready-to-show', () => {
    composeWin.show();
  });

  composeWin.on('closed', () => {
    openComposeWindows.delete(composeWin);
  });

  // Inject custom CSS & dark mode when DOM is ready
  composeWin.webContents.on('dom-ready', () => {
    const settings = settingsStore.loadSettings();
    injectGmailStyles(composeWin.webContents, {
      darkMode: themeManager?.isDark() ?? false,
      hideAds: settings.hidePromotionAds,
      hideSidebar: settings.hideSidebar,
    });

    // Strip Gmail chrome and prevent page scroll in compose popout
    composeWin.webContents.insertCSS(`
      html, body { overflow: hidden !important; }
      header[role="banner"] { display: none !important; }
      div[role="navigation"] { display: none !important; }
      ${getHideSidebarCss()}
    `);
  });

  // Route external links out to system browser
  composeWin.webContents.setWindowOpenHandler(({ url }) => {
    if (
      url.startsWith('https://mail.google.com') ||
      url.startsWith('https://accounts.google.com')
    ) {
      return { action: 'allow' };
    }
    // A pop-out belongs to one account, and its links belong wherever that account's links
    // go: the same browser, and the profile signed in as the same person.
    void openExternalUrl(unwrapRedirectors(url), settingsStore, {
      browser: settingsStore.loadSettings().openLinksIn,
      account: accounts.find((a) => a.partition === partitionName),
    });
    return { action: 'deny' };
  });

  const targetUrl = draftUrl || GMAIL_COMPOSE_URL;
  composeWin.loadURL(targetUrl);

  return composeWin;
}

export function openDetachedThreadWindow(
  preloadPath: string,
  partitionName: string,
  /** The account list, so a pop-out's links open in its own account's browser profile. */
  accounts: AccountConfig[],
  settingsStore: ComposeSettingsStore,
  threadUrl: string,
  themeManager?: import('../owners/theme/theme-manager.js').ThemeManager,
): BrowserWindow {
  const options = createThreadWindowOptions({
    preloadPath,
    partitionName,
  });

  const threadWin = new BrowserWindow(options);
  openComposeWindows.add(threadWin);

  threadWin.once('ready-to-show', () => {
    threadWin.show();
  });

  threadWin.on('closed', () => {
    openComposeWindows.delete(threadWin);
  });

  threadWin.webContents.on('dom-ready', () => {
    const settings = settingsStore.loadSettings();
    injectGmailStyles(threadWin.webContents, {
      darkMode: themeManager?.isDark() ?? false,
      hideAds: settings.hidePromotionAds,
      hideSidebar: settings.hideSidebar,
    });
  });

  // Compose links from within a thread open a compose pop-out
  threadWin.webContents.setWindowOpenHandler(({ url }) => {
    if (url.includes('view=cm')) {
      openDetachedComposeWindow(
        preloadPath,
        partitionName,
        accounts,
        settingsStore,
        url,
        themeManager,
      );
      return { action: 'deny' };
    }
    if (
      url.startsWith('https://mail.google.com') ||
      url.startsWith('https://accounts.google.com')
    ) {
      return { action: 'allow' };
    }
    // A pop-out belongs to one account, and its links belong wherever that account's links
    // go: the same browser, and the profile signed in as the same person.
    void openExternalUrl(unwrapRedirectors(url), settingsStore, {
      browser: settingsStore.loadSettings().openLinksIn,
      account: accounts.find((a) => a.partition === partitionName),
    });
    return { action: 'deny' };
  });

  threadWin.loadURL(threadUrl);

  return threadWin;
}

export function closeAllComposeWindows(): void {
  for (const win of openComposeWindows) {
    if (!win.isDestroyed()) {
      win.close();
    }
  }
  openComposeWindows.clear();
}
