/**
 * The window-scoped IPC registration tracker shared by Magical's calendar owner, window
 * manager and event selection.
 */
import { describe, it, expect, vi } from 'vitest';
import { ipcMain } from 'electron';

vi.mock('electron', async () => {
  const { makeElectronStub } = await import('../../native-stubs.js');
  return makeElectronStub();
});

import { IpcChannels } from '../../../src/main/platform/ipc-channels.js';

describe('IpcChannels', () => {
  it('removes the exact listener registered on each channel when disposed', () => {
    const channels = new IpcChannels();
    channels.listen('test:a', vi.fn());
    channels.listen<{ value: number }>('test:b', vi.fn());
    const registered = new Map(vi.mocked(ipcMain.on).mock.calls);
    expect(registered.size).toBe(2);

    channels.dispose();

    expect(vi.mocked(ipcMain.removeListener).mock.calls).toEqual([
      ['test:a', registered.get('test:a')],
      ['test:b', registered.get('test:b')],
    ]);
  });

  it('does nothing on a second dispose', () => {
    const channels = new IpcChannels();
    channels.listen('test:a', vi.fn());
    channels.dispose();
    vi.mocked(ipcMain.removeListener).mockClear();

    channels.dispose();

    expect(ipcMain.removeListener).not.toHaveBeenCalled();
  });
});
