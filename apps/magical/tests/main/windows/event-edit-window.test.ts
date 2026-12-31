import type { WindowStub } from '../../native-stubs.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The editor window is mostly Electron wiring, so the fakes are the seams that matter: what
 * URL it loads, whether it reuses a window, what it injects and where a link goes.
 */
vi.mock('electron', async () => {
  const { makeElectronStub } = await import('../../native-stubs.js');
  return makeElectronStub();
});

const { BrowserWindow } = await import('electron');

/** Every window the editor has constructed, in order. */
function constructed(): WindowStub[] {
  return (BrowserWindow as unknown as { __all: WindowStub[] }).__all;
}

vi.mock('../../../src/main/platform/links.js', () => ({
  isInternalUrl: (url: string) => url.startsWith('https://calendar.google.com'),
  openExternalUrl: vi.fn(async () => undefined),
}));

const settingsStore = {
  loadSettings: () => ({
    openLinksIn: 'system',
    alwaysJoinInBrowser: false,
    openTodoistLinksInApp: true,
  }),
};

const BASE = 'https://calendar.google.com';

async function load() {
  const module = await import('../../../src/main/windows/event-edit-window.js');
  const links = await import('../../../src/main/platform/links.js');
  return {
    ...module,
    openEventEditWindow: (
      options: Omit<Parameters<typeof module.openEventEditWindow>[0], 'settingsStore'>,
    ) => module.openEventEditWindow({ settingsStore, ...options }) as unknown as WindowStub,
    openExternalUrl: links.openExternalUrl as ReturnType<typeof vi.fn>,
  };
}

describe('openEventEditWindow', () => {
  beforeEach(() => {
    vi.resetModules();
    constructed().length = 0;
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

  it('loads a prefilled create from its own URL without the editor close watcher', async () => {
    const { openEventEditWindow } = await load();
    const templateUrl = `${BASE}/render?action=TEMPLATE&text=Standup`;

    const window = openEventEditWindow({
      url: templateUrl,
      partition: 'persist:one',
      accountIndex: 0,
    });

    expect(window.loadURL).toHaveBeenCalledWith(templateUrl);
    window.webContents._trigger('did-finish-load');
    const scripts = window.webContents.executeJavaScript.mock.calls.map(
      (call) => call[0] as string,
    );
    expect(scripts).toHaveLength(1);
    expect(scripts[0]).toContain('Create event');
  });

  it('focuses the window already open for the same event rather than opening another', async () => {
    const { openEventEditWindow } = await load();
    const options = { eid: 'abc', partition: 'persist:one', accountIndex: 0 };

    const first = openEventEditWindow(options);
    const second = openEventEditWindow(options);

    expect(second).toBe(first);
    expect(constructed()).toHaveLength(1);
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

    expect(constructed()).toHaveLength(2);
  });

  it('stops following the theme once the window is closed', async () => {
    const electron = await import('electron');
    const { openEventEditWindow } = await load();
    const window = openEventEditWindow({ eid: 'abc', partition: 'persist:one', accountIndex: 0 });

    const handler = (electron.nativeTheme.on as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[1];
    window._trigger('closed');

    expect(electron.nativeTheme.off).toHaveBeenCalledWith('updated', handler);
  });

  it('opens a second window for a different event', async () => {
    const { openEventEditWindow } = await load();

    openEventEditWindow({ eid: 'abc', partition: 'persist:one', accountIndex: 0 });
    openEventEditWindow({ eid: 'def', partition: 'persist:one', accountIndex: 0 });

    expect(constructed()).toHaveLength(2);
  });

  it('opens a new window once the first has closed', async () => {
    const { openEventEditWindow } = await load();
    const options = { eid: 'abc', partition: 'persist:one', accountIndex: 0 };

    const first = openEventEditWindow(options);
    first._trigger('closed');
    openEventEditWindow(options);

    expect(constructed()).toHaveLength(2);
  });

  it('opens a window per new-event request, since two drafts are two events', async () => {
    const { openEventEditWindow } = await load();

    openEventEditWindow({ partition: 'persist:one', accountIndex: 0 });
    openEventEditWindow({ partition: 'persist:one', accountIndex: 0 });

    expect(constructed()).toHaveLength(2);
  });

  it('injects the editor text at navigation commit, before the first paint', async () => {
    const { openEventEditWindow } = await load();
    const window = openEventEditWindow({ eid: 'abc', partition: 'persist:one', accountIndex: 0 });

    window.webContents._trigger('did-navigate');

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

    window.webContents._trigger('did-finish-load');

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
    window.webContents._trigger('will-navigate', internal, `${BASE}/calendar/u/0/r/week`);
    expect(internal.preventDefault).not.toHaveBeenCalled();
    expect(openExternalUrl).not.toHaveBeenCalled();

    const external = { preventDefault: vi.fn() };
    window.webContents._trigger('will-navigate', external, 'https://example.com/maps');
    expect(external.preventDefault).toHaveBeenCalled();
    expect(openExternalUrl).toHaveBeenCalledWith(
      'https://example.com/maps',
      settingsStore,
      undefined,
    );
  });

  it('drops an external link once its account has been removed', async () => {
    const { openEventEditWindow, openExternalUrl } = await load();
    const window = openEventEditWindow({
      eid: 'abc',
      partition: 'persist:one',
      accountIndex: 0,
      isAccountCurrent: () => false,
    });

    window.webContents._trigger(
      'will-navigate',
      { preventDefault: vi.fn() },
      'https://example.com/maps',
    );

    expect(openExternalUrl).not.toHaveBeenCalled();
  });

  it('answers a window.open the same way', async () => {
    const { openEventEditWindow, openExternalUrl } = await load();
    const window = openEventEditWindow({ eid: 'abc', partition: 'persist:one', accountIndex: 0 });

    const handler = window.webContents.setWindowOpenHandler.mock.calls[0]?.[0] as (details: {
      url: string;
    }) => { action: string };

    expect(handler({ url: `${BASE}/calendar/u/0/r/week` })).toEqual({ action: 'allow' });
    expect(handler({ url: 'https://example.com/attachment' })).toEqual({ action: 'deny' });
    expect(openExternalUrl).toHaveBeenCalledWith(
      'https://example.com/attachment',
      settingsStore,
      undefined,
    );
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

/**
 * A page the close watcher can run against.
 *
 * The script is the highest-risk code in the window and it never runs in the fake window, so
 * the test runs the text the window would execute, against a stand-in document and timers it
 * controls. That is the same approach `reveal-event.test.ts` takes for the busy check.
 */
function standInPage({ startsWithField = true } = {}) {
  let hasField = startsWithField;
  const observers: Array<{ fire: () => void; disconnected: () => boolean }> = [];
  const timers: Array<{ at: number; run: () => void }> = [];
  let now = 0;

  const document = {
    querySelector: (selector: string) => (hasField ? { selector } : null),
    documentElement: {},
  };
  class StandInObserver {
    private active = true;
    constructor(private readonly callback: () => void) {
      observers.push({
        fire: () => this.active && this.callback(),
        disconnected: () => !this.active,
      });
    }
    observe() {}
    disconnect() {
      this.active = false;
    }
  }
  const intervals: Array<() => void> = [];
  let pathname = '/calendar/u/0/r/eventedit/abc';
  const location = {
    get pathname() {
      return pathname;
    },
  };
  const history = {
    pushState: vi.fn(),
    replaceState: vi.fn(),
  };
  const window = {
    close: vi.fn(),
    addEventListener: vi.fn(),
  } as { close: () => void; [key: string]: unknown };
  const setTimeoutFake = (fn: () => void, ms: number) => {
    timers.push({ at: now + ms, run: fn });
    return timers.length as unknown as ReturnType<typeof setTimeout>;
  };

  return {
    window,
    document,
    observers,
    intervals,
    /** Moves the page to another route the way Google does, through history.pushState. */
    navigateTo(path: string) {
      pathname = path;
      history.pushState({}, '', path);
    },
    setField(present: boolean) {
      hasField = present;
    },
    /** Runs every timer due within the window, in order, as the browser would. */
    advance(ms: number) {
      const until = now + ms;
      for (;;) {
        const due = timers
          .filter((timer) => timer.at <= until)
          .sort((a, b) => a.at - b.at)
          .at(0);
        if (!due) break;
        timers.splice(timers.indexOf(due), 1);
        now = due.at;
        due.run();
      }
      now = until;
    },
    run(script: string) {
      new Function(
        'document',
        'MutationObserver',
        'window',
        'setTimeout',
        'setInterval',
        'location',
        'history',
        script,
      )(
        document,
        StandInObserver,
        window,
        setTimeoutFake,
        (fn: () => void) => intervals.push(fn),
        location,
        history,
      );
    },
  };
}

/** The close-watcher script exactly as the window would execute it. */
async function closeWatcherScript(): Promise<string> {
  const { openEventEditWindow } = await load();
  const window = openEventEditWindow({ eid: 'abc', partition: 'persist:one', accountIndex: 0 });
  window.webContents._trigger('did-finish-load');
  const scripts = window.webContents.executeJavaScript.mock.calls.map((call) => call[0] as string);
  return scripts[1];
}

describe('the editor window close watcher', () => {
  beforeEach(() => {
    vi.resetModules();
    constructed().length = 0;
  });

  it('closes the window when the editor goes, once the absence has settled', async () => {
    const page = standInPage();
    page.run(await closeWatcherScript());

    page.setField(false);
    page.observers[0].fire();
    // Nothing yet: a redraw can drop the field for a moment.
    expect(page.window.close).not.toHaveBeenCalled();

    page.advance(1500);
    expect(page.window.close).toHaveBeenCalled();
  });

  it('closes the window the moment the route leaves the editor', async () => {
    // Save, Cancel and the ✕ all navigate back to the calendar. Waiting for the field to go
    // instead painted the grid behind the closing window.
    const page = standInPage();
    page.run(await closeWatcherScript());

    page.navigateTo('/calendar/u/0/r/week');

    expect(page.window.close).toHaveBeenCalled();
  });

  it('keeps the window while the route is still the editor', async () => {
    const page = standInPage();
    page.run(await closeWatcherScript());

    page.navigateTo('/calendar/u/0/r/eventedit/abc');

    expect(page.window.close).not.toHaveBeenCalled();
  });

  it('keeps the window when the field comes back', async () => {
    const page = standInPage();
    page.run(await closeWatcherScript());

    page.setField(false);
    page.observers[0].fire();
    page.setField(true);
    page.advance(1500);

    expect(page.window.close).not.toHaveBeenCalled();
  });

  it('closes the window when the editor never appears at all', async () => {
    // A stale eid or a refused sign-in: the window would otherwise poll forever.
    const page = standInPage({ startsWithField: false });
    page.run(await closeWatcherScript());

    page.advance(300 * 10);
    expect(page.window.close).not.toHaveBeenCalled();

    page.advance(300 * 31);
    expect(page.window.close).toHaveBeenCalled();
  });

  it('watches once per document, however often the script runs', async () => {
    const page = standInPage();
    const script = await closeWatcherScript();

    page.run(script);
    page.run(script);

    expect(page.observers).toHaveLength(1);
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
