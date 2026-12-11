import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

vi.mock('node:child_process', () => ({
  execFile: (
    _file: string,
    _args: string[],
    callback: (err: unknown, result: { stdout: string; stderr: string }) => void,
  ) => callback(null, { stdout: 'com.apple.Safari', stderr: '' }),
  execFileSync: vi.fn(),
}));

vi.mock('electron', async () => {
  const { makeElectronStub } = await import('./stubs.js');
  const electron = makeElectronStub();
  (electron.app as { getApplicationNameForProtocol: unknown }).getApplicationNameForProtocol =
    vi.fn(() => 'Firefox');
  return electron;
});

import {
  getChromiumProfiles,
  resolveChromiumProfile,
  openExternalUrl,
  getDefaultBrowser,
  SUPPORTED_BROWSERS,
} from '../src/browser-router.js';

describe('browser-router', () => {
  const tmpDir = path.join(os.tmpdir(), `test-browser-router-${Date.now()}`);

  beforeEach(() => {
    fs.mkdirSync(tmpDir, { recursive: true });
  });

  it('SUPPORTED_BROWSERS includes system, chrome, brave, edge, safari and firefox', () => {
    const ids = SUPPORTED_BROWSERS.map((b) => b.id);
    expect(ids).toContain('system');
    expect(ids).toContain('chrome');
    expect(ids).toContain('brave');
    expect(ids).toContain('edge');
    expect(ids).toContain('safari');
    expect(ids).toContain('firefox');
  });

  it('getChromiumProfiles returns empty array when file does not exist', () => {
    const profiles = getChromiumProfiles('chrome', tmpDir);
    expect(profiles).toEqual([]);
  });

  it('getChromiumProfiles parses Local State correctly', () => {
    const chromeDir = path.join(tmpDir, 'Library/Application Support/Google/Chrome');
    fs.mkdirSync(chromeDir, { recursive: true });

    const localState = {
      profile: {
        info_cache: {
          'Profile 1': {
            name: 'Work',
            user_name: 'work@company.com',
            gaia_name: 'Alex Work',
          },
          Default: {
            name: 'Personal',
            user_name: 'personal@gmail.com',
            gaia_name: 'Alex Personal',
          },
        },
      },
    };

    fs.writeFileSync(path.join(chromeDir, 'Local State'), JSON.stringify(localState));

    const profiles = getChromiumProfiles('chrome', tmpDir);
    expect(profiles).toHaveLength(2);
    // Default should be sorted first
    expect(profiles[0]?.directory).toBe('Default');
    expect(profiles[0]?.name).toBe('Personal');
    expect(profiles[0]?.email).toBe('personal@gmail.com');

    expect(profiles[1]?.directory).toBe('Profile 1');
    expect(profiles[1]?.name).toBe('Work');
    expect(profiles[1]?.email).toBe('work@company.com');
  });

  it('resolveChromiumProfile matches explicit profile directory if present', () => {
    const chromeDir = path.join(tmpDir, 'Library/Application Support/Google/Chrome');
    fs.mkdirSync(chromeDir, { recursive: true });

    fs.writeFileSync(
      path.join(chromeDir, 'Local State'),
      JSON.stringify({
        profile: {
          info_cache: {
            'Profile 1': { name: 'Work', user_name: 'work@company.com' },
            Default: { name: 'Personal', user_name: 'personal@gmail.com' },
          },
        },
      }),
    );

    const resolved = resolveChromiumProfile('chrome', 'Profile 1', 'other@test.com', tmpDir);
    expect(resolved).toBe('Profile 1');

    const nonExistent = resolveChromiumProfile('chrome', 'Profile 99', 'other@test.com', tmpDir);
    expect(nonExistent).toBeNull();
  });

  it('resolveChromiumProfile auto-matches profile by account email', () => {
    const chromeDir = path.join(tmpDir, 'Library/Application Support/Google/Chrome');
    fs.mkdirSync(chromeDir, { recursive: true });

    fs.writeFileSync(
      path.join(chromeDir, 'Local State'),
      JSON.stringify({
        profile: {
          info_cache: {
            'Profile 1': { name: 'Work', user_name: 'Work@Company.com' },
            Default: { name: 'Personal', user_name: 'personal@gmail.com' },
          },
        },
      }),
    );

    const matchWork = resolveChromiumProfile('chrome', '_auto', 'work@company.com', tmpDir);
    expect(matchWork).toBe('Profile 1');

    const matchPersonal = resolveChromiumProfile('chrome', undefined, 'PERSONAL@gmail.com', tmpDir);
    expect(matchPersonal).toBe('Default');

    // Nothing matches, so no profile is named and Chromium keeps the one it is in.
    const unknown = resolveChromiumProfile('chrome', '_auto', 'random@xyz.com', tmpDir);
    expect(unknown).toBeNull();
  });

  it('resolveChromiumProfile names no profile when the email matches none', () => {
    const chromeDir = path.join(tmpDir, 'Library/Application Support/Google/Chrome');
    fs.mkdirSync(chromeDir, { recursive: true });

    fs.writeFileSync(
      path.join(chromeDir, 'Local State'),
      JSON.stringify({
        profile: {
          info_cache: {
            Default: { name: 'Personal', user_name: 'personal@gmail.com' },
            'Profile 1': { name: 'Work', user_name: 'work@company.com' },
          },
          last_used: 'Profile 1',
        },
      }),
    );

    // No profile carries the account's address, so the launch line stays free of
    // `--profile-directory` and Chromium opens the link where it already is.
    expect(resolveChromiumProfile('chrome', '_auto', 'random@xyz.com', tmpDir)).toBeNull();
    // A profile that does carry it wins, which is what the email match is for.
    expect(resolveChromiumProfile('chrome', '_auto', 'personal@gmail.com', tmpDir)).toBe('Default');
  });

  it('openExternalUrl honours a chosen profile even when it is already the open one', async () => {
    const chromeDir = path.join(tmpDir, 'Library/Application Support/Google/Chrome');
    fs.mkdirSync(chromeDir, { recursive: true });

    fs.writeFileSync(
      path.join(chromeDir, 'Local State'),
      JSON.stringify({
        profile: {
          info_cache: { Default: { name: 'Personal', user_name: 'personal@gmail.com' } },
          last_used: 'Default',
        },
      }),
    );

    const runner = vi.fn().mockResolvedValue(undefined);

    await openExternalUrl('https://meet.google.com/abc-defg-hij', {
      browser: 'chrome',
      account: { browserProfile: 'Default' },
      customHome: tmpDir,
      fallbackOpenExternal: vi.fn().mockResolvedValue(undefined),
      openCommandRunner: runner,
    });

    // The other account's link may have moved `last_used`; this account asked for this
    // profile, so it gets it rather than whatever window happens to be in front.
    expect(runner).toHaveBeenCalledWith([
      '-b',
      'com.google.Chrome',
      '-n',
      '--args',
      '--profile-directory=Default',
      'https://meet.google.com/abc-defg-hij',
    ]);
  });

  it('resolveChromiumProfile leaves the profile alone when the account says None', () => {
    const chromeDir = path.join(tmpDir, 'Library/Application Support/Google/Chrome');
    fs.mkdirSync(chromeDir, { recursive: true });

    fs.writeFileSync(
      path.join(chromeDir, 'Local State'),
      JSON.stringify({
        profile: {
          info_cache: {
            Default: { name: 'Personal', user_name: 'personal@gmail.com' },
            'Profile 1': { name: 'Work', user_name: 'work@company.com' },
          },
          last_used: 'Profile 1',
        },
      }),
    );

    // `None` outranks the email match: saying it explicitly means "not this account's
    // business which profile is open", which the automatic answer must not override.
    expect(resolveChromiumProfile('chrome', '_none', 'personal@gmail.com', tmpDir)).toBeNull();
  });

  it('openExternalUrl hands the URL to the open window when the profile is the current one', async () => {
    const chromeDir = path.join(tmpDir, 'Library/Application Support/Google/Chrome');
    fs.mkdirSync(chromeDir, { recursive: true });

    fs.writeFileSync(
      path.join(chromeDir, 'Local State'),
      JSON.stringify({
        profile: {
          info_cache: { Default: { name: 'Personal', user_name: 'personal@gmail.com' } },
          last_used: 'Default',
        },
      }),
    );

    const fallback = vi.fn().mockResolvedValue(undefined);
    const runner = vi.fn().mockResolvedValue(undefined);

    await openExternalUrl('https://meet.google.com/abc-defg-hij', {
      browser: 'chrome',
      account: { browserProfile: '_auto', email: 'personal@gmail.com' },
      customHome: tmpDir,
      fallbackOpenExternal: fallback,
      openCommandRunner: runner,
    });

    // `-n` would start a second browser for a profile already on screen, so the automatic
    // answer is handed over without the flag.
    expect(runner).toHaveBeenCalledWith([
      '-b',
      'com.google.Chrome',
      'https://meet.google.com/abc-defg-hij',
    ]);
    expect(fallback).not.toHaveBeenCalled();
  });

  it('openExternalUrl delegates non-http URLs to fallback', async () => {
    const fallback = vi.fn().mockResolvedValue(undefined);
    const runner = vi.fn().mockResolvedValue(undefined);

    await openExternalUrl('mailto:test@example.com', {
      browser: 'chrome',
      fallbackOpenExternal: fallback,
      openCommandRunner: runner,
    });

    expect(fallback).toHaveBeenCalledWith('mailto:test@example.com');
    expect(runner).not.toHaveBeenCalled();
  });

  it('openExternalUrl reuses the open profile without starting a second instance', async () => {
    const chromeDir = path.join(tmpDir, 'Library/Application Support/Google/Chrome');
    fs.mkdirSync(chromeDir, { recursive: true });

    fs.writeFileSync(
      path.join(chromeDir, 'Local State'),
      JSON.stringify({
        profile: {
          info_cache: { Default: { name: 'Personal', user_name: 'personal@gmail.com' } },
          last_used: 'Default',
        },
      }),
    );

    const fallback = vi.fn().mockResolvedValue(undefined);
    const runner = vi.fn().mockResolvedValue(undefined);

    await openExternalUrl('https://meet.google.com/abc-defg-hij', {
      browser: 'chrome',
      account: { browserProfile: '_auto', email: 'personal@gmail.com' },
      customHome: tmpDir,
      fallbackOpenExternal: fallback,
      openCommandRunner: runner,
    });

    expect(runner).toHaveBeenCalledWith([
      '-b',
      'com.google.Chrome',
      'https://meet.google.com/abc-defg-hij',
    ]);
  });

  it('opens a Gmail link in Magimail when it is installed', async () => {
    const fallback = vi.fn().mockResolvedValue(undefined);
    const runner = vi.fn().mockResolvedValue(undefined);

    await openExternalUrl('https://mail.google.com/mail/u/0/#inbox', {
      browser: 'safari',
      isAppInstalled: async () => true,
      fallbackOpenExternal: fallback,
      openCommandRunner: runner,
    });

    expect(fallback).toHaveBeenCalledWith('magimail://inbox');
    expect(runner).not.toHaveBeenCalled();
  });

  it('opens cross-app links even when the browser is set to system default', async () => {
    const fallback = vi.fn().mockResolvedValue(undefined);
    const runner = vi.fn().mockResolvedValue(undefined);

    await openExternalUrl('https://mail.google.com/mail/u/0/#inbox', {
      browser: 'system',
      isAppInstalled: async () => true,
      fallbackOpenExternal: fallback,
      openCommandRunner: runner,
    });

    expect(fallback).toHaveBeenCalledWith('magimail://inbox');
    expect(runner).not.toHaveBeenCalled();
  });

  it('forwards the originating account email in cross-app deep links', async () => {
    const fallback = vi.fn().mockResolvedValue(undefined);
    const runner = vi.fn().mockResolvedValue(undefined);

    await openExternalUrl('https://mail.google.com/mail/u/0/#inbox', {
      account: { email: 'alex@corp.com' },
      isAppInstalled: async () => true,
      fallbackOpenExternal: fallback,
      openCommandRunner: runner,
    });

    expect(fallback).toHaveBeenCalledWith('magimail://inbox?account=alex%40corp.com');
    expect(runner).not.toHaveBeenCalled();
  });

  it('leaves a Gmail link to the browser when Magimail is not installed', async () => {
    const fallback = vi.fn().mockResolvedValue(undefined);
    const runner = vi.fn().mockResolvedValue(undefined);

    await openExternalUrl('https://mail.google.com/mail/u/0/#inbox', {
      browser: 'safari',
      isAppInstalled: async () => false,
      fallbackOpenExternal: fallback,
      openCommandRunner: runner,
    });

    expect(fallback).not.toHaveBeenCalled();
    expect(runner).toHaveBeenCalledWith([
      '-b',
      'com.apple.Safari',
      'https://mail.google.com/mail/u/0/#inbox',
    ]);
  });

  it('opens unwrapped redirector links to Magical when installed', async () => {
    const fallback = vi.fn().mockResolvedValue(undefined);
    const runner = vi.fn().mockResolvedValue(undefined);

    await openExternalUrl(
      'https://www.google.com/url?q=https%3A%2F%2Fcalendar.google.com%2Fcalendar%2Fu%2F0%2Fr%2Ftasks',
      {
        browser: 'safari',
        isAppInstalled: async () => true,
        fallbackOpenExternal: fallback,
        openCommandRunner: runner,
      },
    );

    expect(fallback).toHaveBeenCalledWith('magical://tasks');
    expect(runner).not.toHaveBeenCalled();
  });

  it('openExternalUrl launches native meeting app when hasApplicationForUrl returns true', async () => {
    const fallback = vi.fn().mockResolvedValue(undefined);
    const runner = vi.fn().mockResolvedValue(undefined);
    const hasApplicationForUrl = vi.fn().mockReturnValue(true);

    await openExternalUrl('https://zoom.us/j/12345?pwd=secret', {
      browser: 'chrome',
      fallbackOpenExternal: fallback,
      openCommandRunner: runner,
      hasApplicationForUrl,
    });

    expect(hasApplicationForUrl).toHaveBeenCalledWith(
      'zoommtg://zoom.us/join?action=join&confno=12345&pwd=secret',
    );
    expect(fallback).toHaveBeenCalledWith(
      'zoommtg://zoom.us/join?action=join&confno=12345&pwd=secret',
    );
    expect(runner).not.toHaveBeenCalled();
  });

  it('openExternalUrl falls back to browser when hasApplicationForUrl returns false', async () => {
    const fallback = vi.fn().mockResolvedValue(undefined);
    const runner = vi.fn().mockResolvedValue(undefined);
    const hasApplicationForUrl = vi.fn().mockReturnValue(false);

    await openExternalUrl('https://zoom.us/j/12345?pwd=secret', {
      browser: 'safari',
      fallbackOpenExternal: fallback,
      openCommandRunner: runner,
      hasApplicationForUrl,
    });

    expect(hasApplicationForUrl).toHaveBeenCalled();
    expect(runner).toHaveBeenCalledWith([
      '-b',
      'com.apple.Safari',
      'https://zoom.us/j/12345?pwd=secret',
    ]);
  });

  it('openExternalUrl falls back to browser when native app launch throws', async () => {
    const fallback = vi.fn().mockRejectedValueOnce(new Error('App refused'));
    const runner = vi.fn().mockResolvedValue(undefined);
    const hasApplicationForUrl = vi.fn().mockReturnValue(true);

    await openExternalUrl('https://teams.microsoft.com/l/meetup-join/19%3ameeting_xyz', {
      browser: 'safari',
      fallbackOpenExternal: fallback,
      openCommandRunner: runner,
      hasApplicationForUrl,
    });

    expect(fallback).toHaveBeenCalledWith(
      'msteams://teams.microsoft.com/l/meetup-join/19%3ameeting_xyz',
    );
    expect(runner).toHaveBeenCalledWith([
      '-b',
      'com.apple.Safari',
      'https://teams.microsoft.com/l/meetup-join/19%3ameeting_xyz',
    ]);
  });

  it('openExternalUrl respects custom rewriteUrl hook', async () => {
    const fallback = vi.fn().mockResolvedValue(undefined);
    const runner = vi.fn().mockResolvedValue(undefined);
    const hasApplicationForUrl = vi.fn().mockReturnValue(true);

    await openExternalUrl('https://example.com/custom', {
      browser: 'chrome',
      fallbackOpenExternal: fallback,
      openCommandRunner: runner,
      hasApplicationForUrl,
      rewriteUrl: (url) => url.replace('https://example.com/', 'customapp://'),
    });

    expect(hasApplicationForUrl).toHaveBeenCalledWith('customapp://custom');
    expect(fallback).toHaveBeenCalledWith('customapp://custom');
    expect(runner).not.toHaveBeenCalled();
  });
  it('openExternalUrl delegates system browser to fallback', async () => {
    const fallback = vi.fn().mockResolvedValue(undefined);
    const runner = vi.fn().mockResolvedValue(undefined);

    await openExternalUrl('https://meet.google.com/abc-defg-hij', {
      fallbackOpenExternal: fallback,
      openCommandRunner: runner,
    });

    expect(fallback).toHaveBeenCalledWith('https://meet.google.com/abc-defg-hij');
    expect(runner).not.toHaveBeenCalled();
  });

  it('openExternalUrl launches Safari with bundle ID', async () => {
    const fallback = vi.fn().mockResolvedValue(undefined);
    const runner = vi.fn().mockResolvedValue(undefined);

    await openExternalUrl('https://meet.google.com/abc-defg-hij', {
      browser: 'safari',
      fallbackOpenExternal: fallback,
      openCommandRunner: runner,
    });

    expect(runner).toHaveBeenCalledWith([
      '-b',
      'com.apple.Safari',
      'https://meet.google.com/abc-defg-hij',
    ]);
    expect(fallback).not.toHaveBeenCalled();
  });

  it('openExternalUrl launches Firefox with its bundle ID and no profile flag', async () => {
    const fallback = vi.fn().mockResolvedValue(undefined);
    const runner = vi.fn().mockResolvedValue(undefined);

    await openExternalUrl('https://meet.google.com/abc-defg-hij', {
      browser: 'firefox',
      account: { browserProfile: '_auto', email: 'alex@corp.com' },
      fallbackOpenExternal: fallback,
      openCommandRunner: runner,
    });

    expect(runner).toHaveBeenCalledWith([
      '-b',
      'org.mozilla.firefox',
      'https://meet.google.com/abc-defg-hij',
    ]);
    expect(fallback).not.toHaveBeenCalled();
  });

  it('openExternalUrl launches Chromium with profile flag when profile is found', async () => {
    const chromeDir = path.join(tmpDir, 'Library/Application Support/Google/Chrome');
    fs.mkdirSync(chromeDir, { recursive: true });
    fs.writeFileSync(
      path.join(chromeDir, 'Local State'),
      JSON.stringify({
        profile: {
          info_cache: {
            'Profile 2': { name: 'Work', user_name: 'alex@corp.com' },
          },
        },
      }),
    );

    const fallback = vi.fn().mockResolvedValue(undefined);
    const runner = vi.fn().mockResolvedValue(undefined);

    await openExternalUrl('https://meet.google.com/abc', {
      browser: 'chrome',
      account: {
        browserProfile: '_auto',
        email: 'alex@corp.com',
      },
      customHome: tmpDir,
      fallbackOpenExternal: fallback,
      openCommandRunner: runner,
    });

    expect(runner).toHaveBeenCalledWith([
      '-b',
      'com.google.Chrome',
      '-n',
      '--args',
      '--profile-directory=Profile 2',
      'https://meet.google.com/abc',
    ]);
    expect(fallback).not.toHaveBeenCalled();
  });

  it('openExternalUrl launches Brave and Edge identically', async () => {
    const braveDir = path.join(tmpDir, 'Library/Application Support/BraveSoftware/Brave-Browser');
    fs.mkdirSync(braveDir, { recursive: true });
    fs.writeFileSync(
      path.join(braveDir, 'Local State'),
      JSON.stringify({
        profile: {
          info_cache: {
            Default: { name: 'Person 1', user_name: 'brave@test.com' },
          },
        },
      }),
    );

    const fallback = vi.fn().mockResolvedValue(undefined);
    const runner = vi.fn().mockResolvedValue(undefined);

    await openExternalUrl('https://meet.google.com/abc-defg-hij', {
      browser: 'brave',
      account: { browserProfile: 'Default' },
      customHome: tmpDir,
      fallbackOpenExternal: fallback,
      openCommandRunner: runner,
    });

    expect(runner).toHaveBeenCalledWith([
      '-b',
      'com.brave.Browser',
      '-n',
      '--args',
      '--profile-directory=Default',
      'https://meet.google.com/abc-defg-hij',
    ]);
  });

  it('openExternalUrl falls back to system openExternal when runner fails', async () => {
    const fallback = vi.fn().mockResolvedValue(undefined);
    const runner = vi.fn().mockRejectedValue(new Error('App not found'));

    await openExternalUrl('https://meet.google.com/abc-defg-hij', {
      browser: 'chrome',
      customHome: tmpDir,
      fallbackOpenExternal: fallback,
      openCommandRunner: runner,
    });

    expect(fallback).toHaveBeenCalledWith('https://meet.google.com/abc-defg-hij');
  });

  it('openExternalUrl routes system browser to a chosen profile when the default is Chromium', async () => {
    const chromeDir = path.join(tmpDir, 'Library/Application Support/Google/Chrome');
    fs.mkdirSync(chromeDir, { recursive: true });
    fs.writeFileSync(
      path.join(chromeDir, 'Local State'),
      JSON.stringify({
        profile: {
          info_cache: {
            Default: { name: 'Personal', user_name: 'personal@gmail.com' },
            'Profile 1': { name: 'Work', user_name: 'work@company.com' },
          },
          last_used: 'Profile 1',
        },
      }),
    );

    const fallback = vi.fn().mockResolvedValue(undefined);
    const runner = vi.fn().mockResolvedValue(undefined);

    await openExternalUrl('https://meet.google.com/abc-defg-hij', {
      browser: 'system',
      account: { browserProfile: 'Profile 1', email: 'work@company.com' },
      customHome: tmpDir,
      getDefaultBrowser: () => ({
        id: 'chrome',
        name: 'Google Chrome',
        bundleId: 'com.google.Chrome',
        isChromium: true,
      }),
      fallbackOpenExternal: fallback,
      openCommandRunner: runner,
    });

    expect(runner).toHaveBeenCalledWith([
      '-b',
      'com.google.Chrome',
      '-n',
      '--args',
      '--profile-directory=Profile 1',
      'https://meet.google.com/abc-defg-hij',
    ]);
    expect(fallback).not.toHaveBeenCalled();
  });

  it('openExternalUrl routes system browser by email under _auto when the default is Chromium', async () => {
    const chromeDir = path.join(tmpDir, 'Library/Application Support/Google/Chrome');
    fs.mkdirSync(chromeDir, { recursive: true });
    fs.writeFileSync(
      path.join(chromeDir, 'Local State'),
      JSON.stringify({
        profile: {
          info_cache: {
            Default: { name: 'Personal', user_name: 'personal@gmail.com' },
            'Profile 2': { name: 'Work', user_name: 'alex@corp.com' },
          },
          last_used: 'Default',
        },
      }),
    );

    const fallback = vi.fn().mockResolvedValue(undefined);
    const runner = vi.fn().mockResolvedValue(undefined);

    await openExternalUrl('https://meet.google.com/abc-defg-hij', {
      browser: 'system',
      account: { browserProfile: '_auto', email: 'alex@corp.com' },
      customHome: tmpDir,
      getDefaultBrowser: () => ({
        id: 'chrome',
        name: 'Google Chrome',
        bundleId: 'com.google.Chrome',
        isChromium: true,
      }),
      fallbackOpenExternal: fallback,
      openCommandRunner: runner,
    });

    expect(runner).toHaveBeenCalledWith([
      '-b',
      'com.google.Chrome',
      '-n',
      '--args',
      '--profile-directory=Profile 2',
      'https://meet.google.com/abc-defg-hij',
    ]);
    expect(fallback).not.toHaveBeenCalled();
  });

  it('openExternalUrl leaves system browser on macOS when no profile matches or _none is set', async () => {
    const chromeDir = path.join(tmpDir, 'Library/Application Support/Google/Chrome');
    fs.mkdirSync(chromeDir, { recursive: true });
    fs.writeFileSync(
      path.join(chromeDir, 'Local State'),
      JSON.stringify({
        profile: {
          info_cache: {
            Default: { name: 'Personal', user_name: 'personal@gmail.com' },
          },
        },
      }),
    );

    const chromeDefault = () => ({
      id: 'chrome',
      name: 'Google Chrome',
      bundleId: 'com.google.Chrome',
      isChromium: true,
    });

    const fallback = vi.fn().mockResolvedValue(undefined);
    const runner = vi.fn().mockResolvedValue(undefined);

    await openExternalUrl('https://meet.google.com/abc-defg-hij', {
      browser: 'system',
      account: { browserProfile: '_auto', email: 'unmatched@example.com' },
      customHome: tmpDir,
      getDefaultBrowser: chromeDefault,
      fallbackOpenExternal: fallback,
      openCommandRunner: runner,
    });

    await openExternalUrl('https://meet.google.com/xyz', {
      browser: 'system',
      account: { browserProfile: '_none', email: 'personal@gmail.com' },
      customHome: tmpDir,
      getDefaultBrowser: chromeDefault,
      fallbackOpenExternal: fallback,
      openCommandRunner: runner,
    });

    expect(fallback).toHaveBeenCalledTimes(2);
    expect(fallback).toHaveBeenNthCalledWith(1, 'https://meet.google.com/abc-defg-hij');
    expect(fallback).toHaveBeenNthCalledWith(2, 'https://meet.google.com/xyz');
    expect(runner).not.toHaveBeenCalled();
  });

  it('openExternalUrl leaves system browser on macOS when the default is non-Chromium', async () => {
    const fallback = vi.fn().mockResolvedValue(undefined);
    const runner = vi.fn().mockResolvedValue(undefined);

    await openExternalUrl('https://meet.google.com/abc-defg-hij', {
      browser: 'system',
      account: { browserProfile: 'Profile 1', email: 'alex@corp.com' },
      customHome: tmpDir,
      getDefaultBrowser: () => ({
        id: 'firefox',
        name: 'Firefox',
        bundleId: 'org.mozilla.firefox',
        isChromium: false,
      }),
      fallbackOpenExternal: fallback,
      openCommandRunner: runner,
    });

    expect(fallback).toHaveBeenCalledWith('https://meet.google.com/abc-defg-hij');
    expect(runner).not.toHaveBeenCalled();
  });
});

describe('getDefaultBrowser', () => {
  const plistWith = (...handlers: Record<string, unknown>[]): string =>
    JSON.stringify({ LSHandlers: handlers });

  it('maps a Chromium browser by its https handler bundle identifier', () => {
    const browser = getDefaultBrowser({
      readPlistJson: () =>
        plistWith(
          { LSHandlerURLScheme: 'mailto', LSHandlerRoleAll: 'com.apple.mail' },
          { LSHandlerURLScheme: 'https', LSHandlerRoleAll: 'com.google.Chrome' },
        ),
    });

    expect(browser).toMatchObject({ id: 'chrome', name: 'Google Chrome', isChromium: true });
  });

  it('reads LSHandlerRoleViewer, which is what the system settings row writes', () => {
    const browser = getDefaultBrowser({
      readPlistJson: () =>
        plistWith({ LSHandlerURLScheme: 'https', LSHandlerRoleViewer: 'com.brave.Browser' }),
    });

    expect(browser).toMatchObject({ id: 'brave', isChromium: true });
  });

  it('prefers the role-all entry when both are recorded', () => {
    const browser = getDefaultBrowser({
      readPlistJson: () =>
        plistWith({
          LSHandlerURLScheme: 'https',
          LSHandlerRoleAll: 'com.microsoft.edgemac',
          LSHandlerRoleViewer: 'com.apple.Safari',
        }),
    });

    expect(browser.id).toBe('edge');
  });

  it('falls back to Safari when no https handler is recorded', () => {
    const browser = getDefaultBrowser({
      readPlistJson: () =>
        plistWith({ LSHandlerURLScheme: 'mailto', LSHandlerRoleAll: 'com.apple.mail' }),
    });

    expect(browser).toMatchObject({ id: 'safari', isChromium: false });
  });

  it('maps Firefox by its bundle identifier, without profile support', () => {
    const browser = getDefaultBrowser({
      readPlistJson: () =>
        plistWith({ LSHandlerURLScheme: 'https', LSHandlerRoleAll: 'org.mozilla.firefox' }),
    });

    expect(browser).toMatchObject({
      id: 'firefox',
      name: 'Firefox',
      isChromium: false,
    });
  });

  it('reports a browser outside the list as other, with no profile support', () => {
    const browser = getDefaultBrowser({
      readPlistJson: () =>
        plistWith({ LSHandlerURLScheme: 'https', LSHandlerRoleAll: 'company.thebrowser.Browser' }),
    });

    expect(browser).toMatchObject({
      id: 'other',
      bundleId: 'company.thebrowser.Browser',
      isChromium: false,
    });
  });

  it('falls back to Safari when the plist cannot be read', () => {
    const browser = getDefaultBrowser({
      readPlistJson: () => {
        throw new Error('plutil: file not found');
      },
    });

    expect(browser.id).toBe('safari');
  });

  it('falls back to Safari on a plist with no LSHandlers array', () => {
    const browser = getDefaultBrowser({
      readPlistJson: () => JSON.stringify({}),
    });

    expect(browser.id).toBe('safari');
  });
});
