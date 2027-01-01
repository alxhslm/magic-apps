import { ipcMain, type IpcMainEvent } from 'electron';

/**
 * Registers window-scoped `ipcMain` listeners and takes them back off together.
 *
 * `ipcMain` outlives every window, so a listener left on it is never dropped: each rebuild
 * leaves more for the life of the process, each holding the owner that registered it.
 */
export class IpcChannels {
  private readonly removers: (() => void)[] = [];

  /** Puts one channel on `ipcMain`, keeping the call that takes it off again for `dispose`. */
  public listen<Payload>(
    channel: string,
    listener: (event: IpcMainEvent, payload: Payload) => void,
  ): void {
    ipcMain.on(channel, listener);
    this.removers.push(() => ipcMain.removeListener(channel, listener));
  }

  /** Takes every channel this registered back off `ipcMain`. */
  public dispose(): void {
    for (const remove of this.removers) remove();
    this.removers.length = 0;
  }
}
