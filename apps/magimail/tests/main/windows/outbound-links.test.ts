import type { AccountId } from '@magic-apps/core';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { WindowStub } from '../../native-stubs.js';

const openExternalUrl = vi.fn();
vi.mock('../../../src/main/platform/links.js', () => ({
  openExternalUrl: (...args: unknown[]) => openExternalUrl(...args),
  unwrapRedirectors: (u: string) => u,
}));

const settingsStore = {
  loadSettings: () => ({
    openLinksIn: 'chrome',
    alwaysJoinInBrowser: false,
    hidePromotionAds: false,
    hideSidebar: false,
  }),
};

const accounts = [
  {
    id: 'a1' as AccountId,
    name: 'One',
    color: '#000',
    partition: 'persist:one',
    unreadCount: 0,
    browserProfile: 'Default',
    email: 'one@example.com',
  },
];

vi.mock('../../../src/lib/window.js', () => ({
  createComposeWindowOptions: () => ({}),
  createThreadWindowOptions: () => ({}),
}));
vi.mock('../../../src/lib/css.js', () => ({
  getHideSidebarCss: () => '',
}));
vi.mock('../../../src/main/windows/inject-gmail-styles.js', () => ({
  injectGmailStyles: vi.fn(),
}));

interface Handler {
  (details: { url: string }): { action: string };
}

vi.mock('electron', async () => {
  const { makeElectronStub } = await import('../../native-stubs.js');
  return makeElectronStub();
});

const { BrowserWindow } = await import('electron');

/** The handler the pop-out installed on the window it made last. */
function windowOpenHandler(): Handler {
  const window = (BrowserWindow as unknown as { __lastCreated: WindowStub }).__lastCreated;
  const calls = vi.mocked(window.webContents.setWindowOpenHandler).mock.calls;
  return calls.at(-1)![0] as Handler;
}

import { openDetachedComposeWindow } from '../../../src/main/windows/compose.js';

describe('links clicked in a pop-out', () => {
  beforeEach(() => {
    (BrowserWindow as unknown as { __all: unknown[] }).__all.length = 0;
    openExternalUrl.mockClear();
  });

  it('keeps Gmail and sign-in links inside the pop-out', () => {
    openDetachedComposeWindow(
      '/preload.js',
      'persist:one',
      accounts,
      settingsStore,
      undefined,
      undefined,
    );

    for (const url of [
      'https://mail.google.com/mail/u/0/#inbox',
      'https://accounts.google.com/ServiceLogin',
    ]) {
      expect(windowOpenHandler()({ url })).toEqual({ action: 'allow' });
    }
    expect(openExternalUrl).not.toHaveBeenCalled();
  });

  it('routes regular links as the account that owns the pop-out', () => {
    openDetachedComposeWindow(
      '/preload.js',
      'persist:one',
      accounts,
      settingsStore,
      undefined,
      undefined,
    );

    expect(windowOpenHandler()({ url: 'https://app.notion.com/p/page' })).toEqual({
      action: 'deny',
    });
    expect(openExternalUrl).toHaveBeenCalledWith(
      'https://app.notion.com/p/page',
      settingsStore,
      expect.objectContaining({ browser: 'chrome', account: accounts[0] }),
    );
  });
});
