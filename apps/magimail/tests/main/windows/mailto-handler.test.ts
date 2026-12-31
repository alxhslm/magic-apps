import type { AccountId } from '@magic-apps/core';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handleMailtoUrl, pickAccount } from '../../../src/main/windows/mailto-handler.js';
import { dialog, type BaseWindow } from 'electron';

vi.mock('electron', async () => {
  const { makeElectronStub } = await import('../../native-stubs.js');
  const electron = makeElectronStub();
  return electron;
});

const settingsStore = { loadSettings: () => ({ composeAccountPicker: 'ask' as 'ask' | 'active' }) };

function mockAccountsManager(
  accounts: { id: string; name: string; partition: string }[],
  activeAccountId?: string,
) {
  return {
    getAccounts: () => accounts.map((a) => ({ ...a, color: '#000', unreadCount: 0 })),
    getActiveAccountId: () => activeAccountId ?? accounts[0]?.id ?? '',
    switchAccount: vi.fn(),
    triggerComposePopout: vi.fn().mockResolvedValue(null),
  } as unknown as import('../../../src/main/windows/accounts-manager.js').AccountsManager;
}

describe('handleMailtoUrl', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('ignores non-mailto urls', async () => {
    const mgr = mockAccountsManager([
      { id: 'p' as AccountId, name: 'Personal', partition: 'persist:p' },
    ]);
    await handleMailtoUrl({
      settingsStore,
      url: 'https://example.com',
      accountsManager: mgr,
    });
    expect(mgr.triggerComposePopout).not.toHaveBeenCalled();
  });

  it('calls triggerComposePopout with params for single account', async () => {
    const mgr = mockAccountsManager([
      { id: 'p' as AccountId, name: 'Personal', partition: 'persist:p' },
    ]);
    await handleMailtoUrl({
      settingsStore,
      url: 'mailto:test@example.com?subject=Hello&body=Hi',
      accountsManager: mgr,
    });

    expect(mgr.triggerComposePopout).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'test@example.com',
        subject: 'Hello',
        body: 'Hi',
      }),
      'p',
    );
  });

  it('shows account picker with multiple accounts', async () => {
    const accounts = [
      { id: 'p' as AccountId, name: 'Personal', partition: 'persist:p' },
      { id: 'w' as AccountId, name: 'Work', partition: 'persist:w' },
    ];
    const mgr = mockAccountsManager(accounts);
    const win = { isDestroyed: () => false } as unknown as BaseWindow;

    vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({
      response: 1,
      checkboxChecked: false,
    });

    await handleMailtoUrl({
      settingsStore,
      url: 'mailto:team@example.com',
      accountsManager: mgr,
      mainWindow: win,
    });

    expect(dialog.showMessageBox).toHaveBeenCalled();
    expect(mgr.switchAccount).toHaveBeenCalledWith('w');
    expect(mgr.triggerComposePopout).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'team@example.com',
      }),
      'w',
    );
  });

  it('names the picked account, so a deferred switch cannot redirect the pop-out', async () => {
    const accounts = [
      { id: 'p' as AccountId, name: 'Personal', partition: 'persist:p' },
      { id: 'w' as AccountId, name: 'Work', partition: 'persist:w' },
    ];
    const mgr = mockAccountsManager(accounts);
    // A thread open is holding the active account, so `switchAccount` defers: the active
    // account stays `p` even though the user picked `w`.
    vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({
      response: 1,
      checkboxChecked: false,
    });

    await handleMailtoUrl({
      settingsStore,
      url: 'mailto:team@example.com',
      accountsManager: mgr,
    });

    expect(mgr.triggerComposePopout).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'team@example.com' }),
      'w',
    );
  });

  it('cancels if account picker is dismissed', async () => {
    const accounts = [
      { id: 'p' as AccountId, name: 'Personal', partition: 'persist:p' },
      { id: 'w' as AccountId, name: 'Work', partition: 'persist:w' },
    ];
    const mgr = mockAccountsManager(accounts);
    const win = { isDestroyed: () => false } as unknown as BaseWindow;

    vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({
      response: 2, // Cancel
      checkboxChecked: false,
    });

    await handleMailtoUrl({
      settingsStore,
      url: 'mailto:test@example.com',
      accountsManager: mgr,
      mainWindow: win,
    });

    expect(mgr.triggerComposePopout).not.toHaveBeenCalled();
  });
});

describe('pickAccount', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns the account it picked, not just that it picked one', async () => {
    const mgr = mockAccountsManager([
      { id: 'p' as AccountId, name: 'Personal', partition: 'persist:p' },
    ]);
    const result = await pickAccount(mgr, null, settingsStore);
    expect(result).toBe('p');
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
  });

  it('asks parentless rather than guessing when there is no window', async () => {
    const accounts = [
      { id: 'p' as AccountId, name: 'Personal', partition: 'persist:p' },
      { id: 'w' as AccountId, name: 'Work', partition: 'persist:w' },
    ];
    const mgr = mockAccountsManager(accounts);
    vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({
      response: 1,
      checkboxChecked: false,
    });

    const result = await pickAccount(mgr, null, settingsStore);
    expect(result).toBe('w');
    expect(vi.mocked(dialog.showMessageBox).mock.calls[0]).toHaveLength(1);
    expect(mgr.switchAccount).toHaveBeenCalledWith('w');
  });

  it('returns null when the picker is cancelled', async () => {
    const accounts = [
      { id: 'p' as AccountId, name: 'Personal', partition: 'persist:p' },
      { id: 'w' as AccountId, name: 'Work', partition: 'persist:w' },
    ];
    const mgr = mockAccountsManager(accounts);
    vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({
      response: 2, // Cancel
      checkboxChecked: false,
    });

    expect(await pickAccount(mgr, null, settingsStore)).toBeNull();
    expect(mgr.switchAccount).not.toHaveBeenCalled();
  });
});
