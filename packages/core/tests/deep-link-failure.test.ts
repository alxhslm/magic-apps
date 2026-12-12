import { describe, it, expect, vi } from 'vitest';
import {
  deepLinkFailureReport,
  showDeepLinkFailureDialog,
  type DeepLinkFailure,
  type DeepLinkFailureKeys,
} from '../src/deep-link-failure.js';
import type { UiTranslator } from '../src/ui-strings.js';

vi.mock('electron', async () => {
  const { makeElectronStub } = await import('./stubs.js');
  return makeElectronStub();
});

const { BaseWindow, dialog } = await import('electron');

const failures: DeepLinkFailure[] = ['unusable', 'namedTargetFailed'];

describe('deepLinkFailureReport', () => {
  it('raises a dialog for a named target that did not open', () => {
    expect(deepLinkFailureReport('namedTargetFailed')).toBe('dialog');
  });

  it('logs a link that named nothing, which is what keeps a stray one quiet', () => {
    // Nothing to tell the user, and any page or mail client can launch a custom scheme.
    expect(deepLinkFailureReport('unusable')).toBe('log');
  });

  it('answers for every failure, so a new one cannot fall through', () => {
    for (const failure of failures) {
      expect(['dialog', 'log']).toContain(deepLinkFailureReport(failure));
    }
  });
});

describe('showDeepLinkFailureDialog', () => {
  const keys: DeepLinkFailureKeys = {
    title: 'deepLink.title',
    message: 'deepLink.message',
    detail: 'deepLink.detail',
    dismiss: 'deepLink.dismiss',
  };

  const t: UiTranslator = (key, params) => {
    if (key === 'deepLink.detail') return `Could not open ${params?.target}`;
    return key;
  };

  it("names the target in the detail and uses the app's wording for the rest", async () => {
    vi.mocked(dialog.showMessageBox).mockClear();

    await showDeepLinkFailureDialog(null, keys, 'thread-123', t);

    expect(dialog.showMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'warning',
        title: 'deepLink.title',
        message: 'deepLink.message',
        detail: 'Could not open thread-123',
        buttons: ['deepLink.dismiss'],
      }),
    );
  });

  it('attaches to the window so the dialog is a sheet rather than a floating box', async () => {
    const window = new BaseWindow();
    vi.mocked(dialog.showMessageBox).mockClear();

    await showDeepLinkFailureDialog(window, keys, 'event-9', t);

    expect(vi.mocked(dialog.showMessageBox).mock.calls[0]).toHaveLength(2);
  });

  it('shows an unattached dialog for a destroyed window, which a modal would throw on', async () => {
    const window = new BaseWindow();
    (window as unknown as { isDestroyed: () => boolean }).isDestroyed = () => true;
    vi.mocked(dialog.showMessageBox).mockClear();

    await showDeepLinkFailureDialog(window, keys, 'event-9', t);

    expect(vi.mocked(dialog.showMessageBox).mock.calls[0]).toHaveLength(1);
  });
});
