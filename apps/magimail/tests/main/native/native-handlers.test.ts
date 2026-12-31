import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  hasApplicationForUrl,
  clearHandlerCache,
} from '../../../src/main/native/native-handlers.js';
import * as nativeAddon from '../../../src/main/native/native-addon.js';

vi.mock('../../../src/main/native/native-addon.js', async () => {
  const { makeAddonStub } = await import('../../native-stubs.js');
  return makeAddonStub();
});

const addonAnswer = vi.mocked(nativeAddon.loadAddon().hasApplicationForUrl!);

/** Restores the default answer after a test has bent it. */
beforeEach(() => {
  clearHandlerCache();
  addonAnswer.mockClear();
  addonAnswer.mockReturnValue(true);
  vi.mocked(nativeAddon.loadAddon).mockReset();
});

describe('magimail native handlers', () => {
  it('reports what macOS says about the URL', () => {
    expect(hasApplicationForUrl('zoommtg://zoom.us/join?confno=1')).toBe(true);

    addonAnswer.mockReturnValue(false);
    clearHandlerCache();
    expect(hasApplicationForUrl('zoommtg://zoom.us/join?confno=1')).toBe(false);
  });

  it('asks once per scheme rather than once per meeting', () => {
    hasApplicationForUrl('zoommtg://zoom.us/join?confno=1');
    hasApplicationForUrl('zoommtg://zoom.us/join?confno=2');

    expect(addonAnswer).toHaveBeenCalledTimes(1);
  });

  it('keeps one scheme answer out of another scheme', () => {
    addonAnswer.mockImplementation((url: string) => url.startsWith('zoommtg:'));

    expect(hasApplicationForUrl('zoommtg://zoom.us/join?confno=1')).toBe(true);
    expect(hasApplicationForUrl('msteams://teams.microsoft.com/l/meetup-join/19%3ax')).toBe(false);
  });

  it('says no to a string carrying no scheme rather than asking about it', () => {
    expect(hasApplicationForUrl('not a url')).toBe(false);
    expect(addonAnswer).not.toHaveBeenCalled();
  });

  it('says no when the addon cannot be loaded, so the caller falls back to the browser', () => {
    vi.mocked(nativeAddon.loadAddon).mockImplementation(() => {
      throw new Error('magimail_addon.node not found');
    });

    expect(hasApplicationForUrl('msteams://teams.microsoft.com/l/meetup-join/19%3ax')).toBe(false);
  });

  it('says no when the addon predates the check', () => {
    vi.mocked(nativeAddon.loadAddon).mockReturnValue({} as nativeAddon.NativeAddon);

    expect(hasApplicationForUrl('msteams://teams.microsoft.com/l/meetup-join/19%3ax')).toBe(false);
  });
});
