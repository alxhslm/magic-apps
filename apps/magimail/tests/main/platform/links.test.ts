import type { AccountId } from '@magic-apps/core';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { openExternalUrl } from '../../../src/main/platform/links.js';

const openExternal = vi.hoisted(() => vi.fn());
vi.mock('electron', async () => {
  const { makeElectronStub } = await import('../../native-stubs.js');
  const electron = makeElectronStub();
  electron.shell.openExternal = openExternal;
  return electron;
});

const hasApplicationForUrl = vi.fn((_url: string) => true);
vi.mock('../../../src/main/native/native-handlers.js', () => ({
  hasApplicationForUrl: (url: string) => hasApplicationForUrl(url),
}));

let mockAlwaysJoinInBrowser = false;
const settingsStore = {
  loadSettings: () => ({
    openLinksIn: 'system',
    alwaysJoinInBrowser: mockAlwaysJoinInBrowser,
  }),
};

describe('magimail openExternalUrl', () => {
  const account = {
    id: 'a1' as AccountId,
    name: 'Personal',
    partition: 'persist:a1',
    color: '#111111',
    unreadCount: 0,
    email: 'user@example.com',
    browserProfile: 'Profile 1',
  };

  beforeEach(() => {
    openExternal.mockReset();
    openExternal.mockResolvedValue(undefined);
    hasApplicationForUrl.mockReset();
    hasApplicationForUrl.mockReturnValue(true);
    mockAlwaysJoinInBrowser = false;
  });

  it('keeps Zoom and Teams links in browser when alwaysJoinInBrowser is enabled', async () => {
    mockAlwaysJoinInBrowser = true;
    await openExternalUrl(
      'https://zoom.us/j/1234567890?pwd=secretPassword',
      settingsStore,
      account,
    );

    expect(openExternal).toHaveBeenCalledWith('https://zoom.us/j/1234567890?pwd=secretPassword');
  });

  it('opens Zoom links in native app when installed, keeping pwd', async () => {
    await openExternalUrl(
      'https://zoom.us/j/1234567890?pwd=secretPassword',
      settingsStore,
      account,
    );

    expect(hasApplicationForUrl).toHaveBeenCalledWith(
      'zoommtg://zoom.us/join?action=join&confno=1234567890&pwd=secretPassword',
    );
    expect(openExternal).toHaveBeenCalledWith(
      'zoommtg://zoom.us/join?action=join&confno=1234567890&pwd=secretPassword',
    );
  });

  it('unwraps redirectors before checking meeting links', async () => {
    const wrapped = `https://www.google.com/url?q=${encodeURIComponent('https://zoom.us/j/99999?pwd=abc')}`;
    await openExternalUrl(wrapped, settingsStore, account);

    expect(hasApplicationForUrl).toHaveBeenCalledWith(
      'zoommtg://zoom.us/join?action=join&confno=99999&pwd=abc',
    );
    expect(openExternal).toHaveBeenCalledWith(
      'zoommtg://zoom.us/join?action=join&confno=99999&pwd=abc',
    );
  });

  it('opens Teams links in native app when installed', async () => {
    await openExternalUrl(
      'https://teams.microsoft.com/l/meetup-join/19%3ameeting_xyz',
      settingsStore,
      account,
    );

    expect(hasApplicationForUrl).toHaveBeenCalledWith(
      'msteams://teams.microsoft.com/l/meetup-join/19%3ameeting_xyz',
    );
    expect(openExternal).toHaveBeenCalledWith(
      'msteams://teams.microsoft.com/l/meetup-join/19%3ameeting_xyz',
    );
  });

  it('falls back to browser when client is not installed, without system dialog', async () => {
    hasApplicationForUrl.mockReturnValue(false);

    await openExternalUrl('https://zoom.us/j/1234567890?pwd=abc', settingsStore, account);

    expect(hasApplicationForUrl).toHaveBeenCalled();
    expect(openExternal).toHaveBeenCalledWith('https://zoom.us/j/1234567890?pwd=abc');
  });

  it('falls back to browser when native app throws on open', async () => {
    openExternal.mockRejectedValueOnce(new Error('Launch failed'));

    await openExternalUrl(
      'https://teams.microsoft.com/l/meetup-join/19%3ameeting_xyz',
      settingsStore,
      account,
    );

    expect(openExternal).toHaveBeenNthCalledWith(
      1,
      'msteams://teams.microsoft.com/l/meetup-join/19%3ameeting_xyz',
    );
    expect(openExternal).toHaveBeenNthCalledWith(
      2,
      'https://teams.microsoft.com/l/meetup-join/19%3ameeting_xyz',
    );
  });

  it('opens regular web links directly in browser without asking about native apps', async () => {
    await openExternalUrl('https://github.com/alxhslm/magic-apps', settingsStore, account);

    expect(hasApplicationForUrl).not.toHaveBeenCalled();
    expect(openExternal).toHaveBeenCalledWith('https://github.com/alxhslm/magic-apps');
  });
});
