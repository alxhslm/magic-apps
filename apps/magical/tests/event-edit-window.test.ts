import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The editor window is mostly Electron wiring, so the fakes are the seams that matter: what
 * URL it loads, whether it reuses a window, what it injects and where a link goes.
 */
class FakeWebContents extends EventEmitter {
  insertCSS = vi.fn(async () => 'css-key');
  executeJavaScript = vi.fn(async () => undefined);
  setWindowOpenHandler = vi.fn();
  loadURL = vi.fn(async () => undefined);
}

class FakeWindow extends EventEmitter {
  webContents = new FakeWebContents();
  loadURL = vi.fn(async () => undefined);
  focus = vi.fn();
  restore = vi.fn();
  setBackgroundColor = vi.fn();
  isDestroyed = vi.fn(() => false);
  isMinimized = vi.fn(() => false);
}

const constructed: FakeWindow[] = [];

vi.mock('electron', () => ({
  BrowserWindow: vi.fn(function () {
    const window = new FakeWindow();
    constructed.push(window);
    return window;
  }),
  nativeTheme: { shouldUseDarkColors: false, on: vi.fn(), off: vi.fn() },
}));

vi.mock('../src/links.js', () => ({
  isInternalUrl: (url: string) => url.startsWith('https://calendar.google.com'),
  openExternalUrl: vi.fn(async () => undefined),
}));

const BASE = 'https://calendar.google.com';

async function load() {
  const module = await import('../src/event-edit-window.js');
  const links = await import('../src/links.js');
  return { ...module, openExternalUrl: links.openExternalUrl as ReturnType<typeof vi.fn> };
}

describe('openEventEditWindow', () => {
  beforeEach(() => {
    vi.resetModules();
    constructed.length = 0;
  });

  it('loads the editor for the account’s index and the event', async () => {
    const { openEventEditWindow } = await load();

    const window = openEventEditWindow({
      eid: 'abc/def',
      partition: 'persist:one',
      accountIndex: 2,
      email: 'me@work.com',
    });

    expect(window.loadURL).toHaveBeenCalledWith(`${BASE}/calendar/u/2/r/eventedit/abc%2Fdef`);
  });

  it('opens the new-event editor when there is no event', async () => {
    const { openEventEditWindow } = await load();

    const window = openEventEditWindow({ partition: 'persist:one', accountIndex: 0 });

    expect(window.loadURL).toHaveBeenCalledWith(`${BASE}/calendar/u/0/r/eventedit`);
  });

  it('focuses the window already open for the same event rather than opening another', async () => {
    const { openEventEditWindow } = await load();
    const options = { eid: 'abc', partition: 'persist:one', accountIndex: 0 };

    const first = openEventEditWindow(options);
    const second = openEventEditWindow(options);

    expect(second).toBe(first);
    expect(constructed).toHaveLength(1);
    expect(first.focus).toHaveBeenCalled();
  });

  it('restores a minimised window before focusing it', async () => {
    const { openEventEditWindow } = await load();
    const options = { eid: 'abc', partition: 'persist:one', accountIndex: 0 };

    const first = openEventEditWindow(options);
    first.isMinimized = vi.fn(() => true);
    openEventEditWindow(options);

    expect(first.restore).toHaveBeenCalled();
  });

  it('opens a fresh window when the one on record has gone', async () => {
    const { openEventEditWindow } = await load();
    const options = { eid: 'abc', partition: 'persist:one', accountIndex: 0 };

    const first = openEventEditWindow(options);
    first.isDestroyed = vi.fn(() => true);
    openEventEditWindow(options);

    expect(constructed).toHaveLength(2);
  });

  it('stops following the theme once the window is closed', async () => {
    const electron = await import('electron');
    const { openEventEditWindow } = await load();
    const window = openEventEditWindow({ eid: 'abc', partition: 'persist:one', accountIndex: 0 });

    const handler = (electron.nativeTheme.on as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[1];
    window.emit('closed');

    expect(electron.nativeTheme.off).toHaveBeenCalledWith('updated', handler);
  });

  it('opens a second window for a different event', async () => {
    const { openEventEditWindow } = await load();

    openEventEditWindow({ eid: 'abc', partition: 'persist:one', accountIndex: 0 });
    openEventEditWindow({ eid: 'def', partition: 'persist:one', accountIndex: 0 });

    expect(constructed).toHaveLength(2);
  });

  it('opens a new window once the first has closed', async () => {
    const { openEventEditWindow } = await load();
    const options = { eid: 'abc', partition: 'persist:one', accountIndex: 0 };

    const first = openEventEditWindow(options);
    first.emit('closed');
    openEventEditWindow(options);

    expect(constructed).toHaveLength(2);
  });

  it('opens a window per new-event request, since two drafts are two events', async () => {
    const { openEventEditWindow } = await load();

    openEventEditWindow({ partition: 'persist:one', accountIndex: 0 });
    openEventEditWindow({ partition: 'persist:one', accountIndex: 0 });

    expect(constructed).toHaveLength(2);
  });

  it('injects the editor text at navigation commit, before the first paint', async () => {
    const { openEventEditWindow } = await load();
    const window = openEventEditWindow({ eid: 'abc', partition: 'persist:one', accountIndex: 0 });

    window.webContents.emit('did-navigate');

    expect(window.webContents.insertCSS).toHaveBeenCalledTimes(1);
    const [css, options] = window.webContents.insertCSS.mock.calls[0] as [
      string,
      { cssOrigin: string },
    ];
    // User origin, because the page's own rules cannot override it otherwise.
    expect(options).toEqual({ cssOrigin: 'user' });
    expect(css).toContain('justify-content: flex-start');
  });

  it('titles the window after the event and watches the editor once loaded', async () => {
    const { openEventEditWindow } = await load();
    const window = openEventEditWindow({
      eid: 'abc',
      partition: 'persist:one',
      accountIndex: 0,
      email: 'me@work.com',
    });

    window.webContents.emit('did-finish-load');

    const scripts = window.webContents.executeJavaScript.mock.calls.map(
      (call) => call[0] as string,
    );
    expect(scripts).toHaveLength(2);
    expect(scripts[0]).toContain('me@work.com - Google Calendar');
    // The close watcher is bounded, so an editor that never loads cannot poll forever.
    expect(scripts[1]).toContain('MAX_TICKS');
  });

  it('keeps a Google page in the window and sends anything else to the browser', async () => {
    const { openEventEditWindow, openExternalUrl } = await load();
    const window = openEventEditWindow({ eid: 'abc', partition: 'persist:one', accountIndex: 0 });

    const internal = { preventDefault: vi.fn() };
    window.webContents.emit('will-navigate', internal, `${BASE}/calendar/u/0/r/week`);
    expect(internal.preventDefault).not.toHaveBeenCalled();
    expect(openExternalUrl).not.toHaveBeenCalled();

    const external = { preventDefault: vi.fn() };
    window.webContents.emit('will-navigate', external, 'https://example.com/maps');
    expect(external.preventDefault).toHaveBeenCalled();
    expect(openExternalUrl).toHaveBeenCalledWith('https://example.com/maps', undefined);
  });

  it('answers a window.open the same way', async () => {
    const { openEventEditWindow, openExternalUrl } = await load();
    const window = openEventEditWindow({ eid: 'abc', partition: 'persist:one', accountIndex: 0 });

    const handler = window.webContents.setWindowOpenHandler.mock.calls[0]?.[0] as (details: {
      url: string;
    }) => { action: string };

    expect(handler({ url: `${BASE}/calendar/u/0/r/week` })).toEqual({ action: 'allow' });
    expect(handler({ url: 'https://example.com/attachment' })).toEqual({ action: 'deny' });
    expect(openExternalUrl).toHaveBeenCalledWith('https://example.com/attachment', undefined);
  });

  it('repaints the window when the theme changes', async () => {
    const electron = await import('electron');
    const { openEventEditWindow } = await load();
    const window = openEventEditWindow({ eid: 'abc', partition: 'persist:one', accountIndex: 0 });
    window.setBackgroundColor.mockClear();

    const handler = (electron.nativeTheme.on as ReturnType<typeof vi.fn>).mock.calls.at(
      -1,
    )?.[1] as () => void;
    handler();

    expect(window.setBackgroundColor).toHaveBeenCalled();
  });
});

describe('isEditableEid', () => {
  it('refuses the ids Google answers with an error page', async () => {
    const { isEditableEid } = await load();

    expect(isEditableEid('ttb_abc')).toBe(false);
    expect(isEditableEid('_WL_abc')).toBe(false);
    // The form a task carries out of the detail panel and the event cache.
    expect(isEditableEid('tasks_occurrence-1')).toBe(false);
  });

  it('accepts an event id and a new event', async () => {
    const { isEditableEid } = await load();

    expect(isEditableEid('abc123')).toBe(true);
    expect(isEditableEid(undefined)).toBe(true);
  });
});
