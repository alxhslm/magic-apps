import os from 'node:os';
import { vi } from 'vitest';
import type { Mock } from 'vitest';
import type * as Electron from 'electron';

/**
 * Shared stubs for the boundaries a unit test sits behind: Electron and the
 * logger.
 *
 * Each factory returns the whole mocked module, so a test overrides only the
 * members its scenario bends and reaches the spies through the mocked module
 * with `vi.mocked`. Both are imported inside the `vi.mock` factory because that
 * is the hoisting-safe way to call them.
 *
 * The defaults describe a live, quiet page: nothing has navigated, every script
 * answers `true`, and no listener has fired. A test that asserts on an answer
 * has to give the page one.
 */

type Handler = (...args: unknown[]) => void;

/** Fires an event a suite drives, the way the OS or Chromium would. */
type Trigger = (event: string, ...args: unknown[]) => void;

type Listener = { handler: Handler; once: boolean };

type Dispatcher = Handler & { listeners: Listener[] };

function makeListeners() {
  /**
   * One dispatcher per event, which is what a test reaches for. Its listeners live
   * on the dispatcher rather than beside it, so `handlers.clear()` forgets them:
   * a suite that reinstalls the production code per test does not accumulate the
   * handlers the previous test registered.
   */
  const handlers = new Map<string, Dispatcher>();

  function register(event: string, handler: Handler, once = false): void {
    const existing = handlers.get(event);
    if (existing) {
      existing.listeners.push({ handler, once });
      return;
    }

    const dispatcher = ((...args: unknown[]) => {
      // A `once` listener is dropped before it runs, as Electron does, so a test
      // that fires an event twice does not see it handled twice.
      for (const listener of [...dispatcher.listeners]) {
        if (listener.once) {
          dispatcher.listeners = dispatcher.listeners.filter((entry) => entry !== listener);
        }
        listener.handler(...args);
      }
    }) as Dispatcher;
    dispatcher.listeners = [{ handler, once }];
    handlers.set(event, dispatcher);
  }

  function remove(event: string, handler: Handler): void {
    const dispatcher = handlers.get(event);
    if (!dispatcher) return;
    dispatcher.listeners = dispatcher.listeners.filter((entry) => entry.handler !== handler);
    if (dispatcher.listeners.length === 0) handlers.delete(event);
  }

  function trigger(event: string, ...args: unknown[]): void {
    handlers.get(event)?.(...args);
  }

  return { handlers, register, remove, trigger };
}

/**
 * An object the production code subscribes to. `handlers` holds one dispatcher
 * per event, so a test fires an event the way the OS would.
 */
function makeEmitter() {
  const { handlers, register, remove, trigger } = makeListeners();

  return {
    handlers,
    __handlers: handlers,
    _trigger: trigger,
    on: vi.fn((event: string, handler: Handler) => register(event, handler)),
    once: vi.fn((event: string, handler: Handler) => register(event, handler, true)),
    off: vi.fn((event: string, handler: Handler) => remove(event, handler)),
    removeListener: vi.fn((event: string, handler: Handler) => remove(event, handler)),
  };
}

export interface WebContentsStub {
  partition: string;
  /** One dispatcher per event a test can call, mirroring `__handlers`. */
  handlers: Map<string, Handler>;
  __handlers: Map<string, Handler>;
  /** Point `getURL` at a page without going through `loadURL`. */
  setUrl: (url: string) => void;
  /** Fire an event the production code subscribed to. */
  _trigger: Trigger;
  loadURL: Mock;
  loadFile: Mock;
  reload: Mock;
  close: Mock;
  isDestroyed: Mock;
  getURL: Mock;
  getTitle: Mock;
  on: Mock;
  once: Mock;
  off: Mock;
  removeListener: Mock;
  isLoading: Mock;
  insertCSS: Mock;
  removeInsertedCSS: Mock;
  setWindowOpenHandler: Mock;
  executeJavaScript: Mock;
  sendInputEvent: Mock;
  send: Mock;
  focus: Mock;
  print: Mock;
  printToPDF: Mock;
  findInPage: Mock;
  stopFindInPage: Mock;
  mainFrame: {
    url: string;
    frames: unknown[];
    isDestroyed: () => boolean;
    executeJavaScript: Mock;
  };
  navigationHistory: {
    canGoBack: Mock;
    goBack: Mock;
    canGoForward: Mock;
    goForward: Mock;
  };
  [member: string]: unknown;
}

export interface WebContentsStubOptions {
  partition?: string;
  /** The page `getURL` starts on; `about:blank` when unset. */
  url?: string;
  overrides?: Record<string, unknown>;
}

export function makeWebContentsStub(options: WebContentsStubOptions = {}): WebContentsStub {
  const { partition = '', url = 'about:blank', overrides = {} } = options;
  const { handlers, register, remove, trigger } = makeListeners();
  let currentUrl = url;
  let destroyed = false;

  const webContents = {
    partition,
    handlers,
    __handlers: handlers,
    setUrl: (next: string) => {
      currentUrl = next;
    },
    loadURL: vi.fn(() => Promise.resolve()),
    loadFile: vi.fn(() => Promise.resolve()),
    reload: vi.fn(),
    close: vi.fn(() => {
      destroyed = true;
    }),
    isDestroyed: vi.fn(() => destroyed),
    getURL: vi.fn(() => currentUrl),
    getTitle: vi.fn(() => ''),
    on: vi.fn((event: string, handler: Handler) => register(event, handler)),
    once: vi.fn((event: string, handler: Handler) => register(event, handler, true)),
    off: vi.fn((event: string, handler: Handler) => remove(event, handler)),
    removeListener: vi.fn((event: string, handler: Handler) => remove(event, handler)),
    isLoading: vi.fn(() => false),
    insertCSS: vi.fn(() => Promise.resolve('')),
    removeInsertedCSS: vi.fn(() => Promise.resolve()),
    setBackgroundThrottling: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    executeJavaScript: vi.fn(() => Promise.resolve(true)),
    sendInputEvent: vi.fn(),
    send: vi.fn(),
    focus: vi.fn(),
    print: vi.fn(),
    printToPDF: vi.fn(() => Promise.resolve(Buffer.alloc(0))),
    findInPage: vi.fn(),
    stopFindInPage: vi.fn(),
    mainFrame: {
      url,
      frames: [],
      isDestroyed: () => destroyed,
      executeJavaScript: vi.fn(() => Promise.resolve(true)),
    },
    navigationHistory: {
      canGoBack: vi.fn(() => false),
      goBack: vi.fn(),
      canGoForward: vi.fn(() => false),
      goForward: vi.fn(),
    },
    ...overrides,
  } as unknown as WebContentsStub;

  (webContents as unknown as { _trigger: Trigger })._trigger = trigger;

  return webContents;
}

export interface ViewStub {
  webContents: WebContentsStub;
  setBounds: Mock;
  setBackgroundColor: Mock;
  setVisible: Mock;
  [member: string]: unknown;
}

export interface WindowStub {
  _trigger: Trigger;
  contentView: {
    children: unknown[];
    addChildView: Mock;
    removeChildView: Mock;
  };
  webContents: WebContentsStub;
  on: Mock;
  show: Mock;
  hide: Mock;
  setBackgroundColor: Mock;
  setBounds: Mock;
  getBounds: Mock;
  getContentBounds: Mock;
  [member: string]: unknown;
}

/** The options a `WebContentsView` is constructed with. */
export interface ViewInit {
  webPreferences?: { partition?: string };
}

export interface WindowStubClass {
  new (options?: Record<string, unknown>): WindowStub;
  __all: WindowStub[];
  __lastCreated: WindowStub | undefined;
  /** One map for every window the class made, as the hand-rolled copies had. */
  __handlers: Map<string, Handler>;
  /** Electron's own accessor, over the windows this class made. */
  getAllWindows: Mock;
}

export interface ViewStubClass {
  new (options?: ViewInit): ViewStub;
  __all: ViewStub[];
  __lastCreated: ViewStub | undefined;
}

export interface ElectronStubOverrides {
  /** Registry the constructed views are appended to, if a test wants its own. */
  views?: ViewStub[];
  /** Registry the constructed windows are appended to. */
  windows?: WindowStub[];
  /** Build the webContents a view gets, when a test needs a bespoke page. */
  makeWebContents?: (init: { partition: string }) => WebContentsStub;
  /** Called with each view as it is constructed, for a scenario about the next one. */
  onViewCreated?: (view: ViewStub) => void;
  [member: string]: unknown;
}

type AppStub = Pick<Electron.App, 'getPath' | 'getVersion' | 'quit' | 'on' | 'whenReady'> & {
  name: string;
  isPackaged: boolean;
  dock: Pick<
    Electron.Dock,
    'setBadge' | 'getBadge' | 'bounce' | 'cancelBounce' | 'setIcon' | 'hide' | 'show'
  >;
  getApplicationNameForProtocol: (url: string) => string;
};

type DialogStub = Pick<Electron.Dialog, 'showMessageBox' | 'showSaveDialog'>;
type ShellStub = Pick<Electron.Shell, 'openExternal' | 'showItemInFolder'>;
type ClipboardStub = Pick<Electron.Clipboard, 'writeText'>;
type NativeThemeStub = Pick<Electron.NativeTheme, 'on' | 'off'>;
type PowerMonitorStub = Pick<Electron.PowerMonitor, 'on' | 'removeListener'>;
type SessionModuleStub = Pick<typeof Electron.session, 'fromPartition'>;

export interface ElectronStub {
  BaseWindow: WindowStubClass;
  BrowserWindow: WindowStubClass;
  WebContentsView: ViewStubClass;
  app: AppStub;
  dialog: DialogStub;
  shell: ShellStub;
  clipboard: ClipboardStub;
  nativeTheme: NativeThemeStub;
  powerMonitor: PowerMonitorStub;
  session: SessionModuleStub;
  [member: string]: unknown;
}

function makeWindowStub(webContents: WebContentsStub, handlers: Map<string, Handler>): WindowStub {
  const { register, remove, trigger } = makeListeners();
  const children: unknown[] = [];

  const window = {
    _trigger: trigger,
    contentView: {
      children,
      addChildView: vi.fn((view: unknown, index?: number) => {
        if (typeof index === 'number') children.splice(index, 0, view);
        else children.push(view);
      }),
      removeChildView: vi.fn((view: unknown) => {
        const at = children.indexOf(view);
        if (at >= 0) children.splice(at, 1);
      }),
    },
    webContents,
    // The shared map is what a suite fires a window event through, and it holds one
    // handler per event; the window's own dispatcher keeps them all.
    on: vi.fn((event: string, handler: Handler) => {
      register(event, handler);
      handlers.set(event, handler);
    }),
    once: vi.fn((event: string, handler: Handler) => {
      register(event, handler, true);
      handlers.set(event, handler);
    }),
    off: vi.fn((event: string, handler: Handler) => {
      remove(event, handler);
      if (handlers.get(event) === handler) handlers.delete(event);
    }),
    removeListener: vi.fn((event: string, handler: Handler) => {
      remove(event, handler);
      if (handlers.get(event) === handler) handlers.delete(event);
    }),
    // A real window emits these, and production code reacts to them: a window shown
    // only to let its page run hides itself again on `show`.
    show: vi.fn(() => trigger('show')),
    showInactive: vi.fn(() => trigger('show')),
    hide: vi.fn(() => trigger('hide')),
    focus: vi.fn(),
    blur: vi.fn(),
    isDestroyed: vi.fn(() => false),
    isVisible: vi.fn(() => true),
    isFocused: vi.fn(() => true),
    isMinimized: vi.fn(() => false),
    isMaximized: vi.fn(() => false),
    isFullScreen: vi.fn(() => false),
    restore: vi.fn(),
    maximize: vi.fn(),
    unmaximize: vi.fn(),
    minimize: vi.fn(),
    destroy: vi.fn(),
    close: vi.fn(),
    loadURL: vi.fn(() => Promise.resolve()),
    loadFile: vi.fn(() => Promise.resolve()),
    setBackgroundColor: vi.fn(),
    setTitle: vi.fn(),
    setBounds: vi.fn(),
    getBounds: vi.fn(() => ({ x: 0, y: 0, width: 1200, height: 800 })),
    getContentBounds: vi.fn(() => ({ x: 0, y: 0, width: 1200, height: 800 })),
    getContentSize: vi.fn(() => [1200, 800]),
    setContentSize: vi.fn(),
    setSheetOffset: vi.fn(),
    getNativeWindowHandle: vi.fn(() => Buffer.alloc(8)),
    setVibrancy: vi.fn(),
    setTrafficLightPosition: vi.fn(),
    setWindowButtonVisibility: vi.fn(),
    setRepresentedFilename: vi.fn(),
    setDocumentEdited: vi.fn(),
    setSimpleFullScreen: vi.fn(),
    setAlwaysOnTop: vi.fn(),
    setVisibleOnAllWorkspaces: vi.fn(),
    capturePage: vi.fn(() => Promise.resolve(null)),
  } as unknown as WindowStub;

  return window;
}

/**
 * Build the whole `electron` module. `BaseWindow` and `BrowserWindow` are the
 * same class, as the hand-rolled copies had them: a suite that constructs one
 * reaches the other's registry and handlers.
 */
export function makeElectronStub(overrides: ElectronStubOverrides = {}): ElectronStub {
  const {
    views = [],
    windows = [],
    makeWebContents = (init: { partition: string }) =>
      makeWebContentsStub({ partition: init.partition }),
    onViewCreated,
    ...moduleOverrides
  } = overrides;

  const windowHandlers = new Map<string, Handler>();

  const WindowClass = function Window(this: WindowStub) {
    const stub = makeWindowStub(makeWebContentsStub({ url: 'about:blank' }), windowHandlers);
    Object.assign(this, stub);
    windows.push(this);
    WindowClass.__lastCreated = this;
  } as unknown as WindowStubClass;
  WindowClass.__all = windows;
  WindowClass.__lastCreated = undefined;
  WindowClass.__handlers = windowHandlers;
  WindowClass.getAllWindows = vi.fn(() => windows);

  const ViewClass = function WebContentsView(this: ViewStub, options?: ViewInit) {
    const partition = options?.webPreferences?.partition ?? '';
    Object.assign(this, {
      webContents: makeWebContents({ partition }),
      setBounds: vi.fn(),
      setBackgroundColor: vi.fn(),
      setVisible: vi.fn(),
    });
    views.push(this);
    ViewClass.__lastCreated = this;
    onViewCreated?.(this);
  } as unknown as ViewStubClass;
  ViewClass.__all = views;
  ViewClass.__lastCreated = undefined;

  const sessionStub = () => ({
    setUserAgent: vi.fn(),
    getUserAgent: vi.fn(() => ''),
    webRequest: {
      onBeforeSendHeaders: vi.fn(),
      onBeforeRequest: vi.fn(),
      onHeadersReceived: vi.fn(),
      onCompleted: vi.fn(),
    },
    cookies: {
      get: vi.fn(() => Promise.resolve([])),
      set: vi.fn(() => Promise.resolve()),
      remove: vi.fn(() => Promise.resolve()),
      flushStore: vi.fn(() => Promise.resolve()),
    },
    clearStorageData: vi.fn(() => Promise.resolve()),
    clearCache: vi.fn(() => Promise.resolve()),
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    isPersistent: vi.fn(() => true),
    getStoragePath: vi.fn(() => os.tmpdir()),
  });

  const defaultSession = sessionStub();
  // Electron hands back one session per partition, and the suites rely on that
  // identity to reach the object the production code configured.
  const partitions = new Map<string, ReturnType<typeof sessionStub>>();

  const appStub = {
    ...makeEmitter(),
    name: 'Test App',
    getPath: vi.fn(() => os.tmpdir()),
    setPath: vi.fn(),
    getVersion: vi.fn(() => '0.0.0-test'),
    getAppPath: vi.fn(() => os.tmpdir()),
    isPackaged: false,
    isReady: vi.fn(() => true),
    isHidden: vi.fn(() => false),
    whenReady: vi.fn(() => Promise.resolve()),
    quit: vi.fn(),
    exit: vi.fn(),
    focus: vi.fn(),
    hide: vi.fn(),
    show: vi.fn(),
    requestSingleInstanceLock: vi.fn(() => true),
    releaseSingleInstanceLock: vi.fn(),
    getLoginItemSettings: vi.fn(() => ({ openAtLogin: false, openAsHidden: false })),
    setLoginItemSettings: vi.fn(),
    setAsDefaultProtocolClient: vi.fn(() => true),
    isDefaultProtocolClient: vi.fn(() => false),
    getApplicationNameForProtocol: vi.fn(() => ''),
    showAboutPanel: vi.fn(),
    setAboutPanelOptions: vi.fn(),
    setActivationPolicy: vi.fn(),
    addRecentDocument: vi.fn(),
    commandLine: {
      appendSwitch: vi.fn(),
      hasSwitch: vi.fn(() => false),
      getSwitchValue: vi.fn(() => ''),
    },
    dock: {
      setBadge: vi.fn(),
      getBadge: vi.fn(() => ''),
      bounce: vi.fn(() => 0),
      cancelBounce: vi.fn(),
      setIcon: vi.fn(),
      hide: vi.fn(),
      show: vi.fn(),
    },
  };

  const display = {
    id: 1,
    bounds: { x: 0, y: 0, width: 1512, height: 982 },
    workArea: { x: 0, y: 0, width: 1512, height: 950 },
    size: { width: 1512, height: 982 },
    workAreaSize: { width: 1512, height: 950 },
    scaleFactor: 2,
    rotation: 0,
    internal: true,
    label: 'Test Display',
  };

  const electron = {
    BaseWindow: WindowClass,
    BrowserWindow: WindowClass,
    WebContentsView: ViewClass,
    app: appStub,
    session: {
      defaultSession,
      fromPartition: vi.fn((partition: string) => {
        // An empty partition is the default session, as Electron has it.
        if (!partition) return defaultSession;
        const existing = partitions.get(partition);
        if (existing) return existing;
        const created = sessionStub();
        partitions.set(partition, created);
        return created;
      }),
    },
    ipcMain: {
      ...makeEmitter(),
      handle: vi.fn(),
      handleOnce: vi.fn(),
      removeHandler: vi.fn(),
      removeAllListeners: vi.fn(),
    },
    shell: {
      openExternal: vi.fn(() => Promise.resolve()),
      openPath: vi.fn(() => Promise.resolve('')),
      showItemInFolder: vi.fn(),
      trashItem: vi.fn(() => Promise.resolve()),
      moveItemToTrash: vi.fn(() => true),
      beep: vi.fn(),
    },
    dialog: {
      showMessageBox: vi.fn(() => Promise.resolve({ response: 0, checkboxChecked: false })),
      showMessageBoxSync: vi.fn(() => 0),
      showOpenDialog: vi.fn(() => Promise.resolve({ canceled: true, filePaths: [] })),
      showSaveDialog: vi.fn(() => Promise.resolve({ canceled: true, filePath: undefined })),
      showErrorBox: vi.fn(),
    },
    Menu: {
      buildFromTemplate: vi.fn((template: unknown) => template),
      setApplicationMenu: vi.fn(),
      getApplicationMenu: vi.fn(() => null),
      popup: vi.fn(),
    },
    nativeTheme: {
      ...makeEmitter(),
      themeSource: 'system',
      shouldUseDarkColors: false,
      shouldUseHighContrastColors: false,
    },
    powerMonitor: {
      ...makeEmitter(),
      isOnBatteryPower: vi.fn(() => false),
      getSystemIdleTime: vi.fn(() => 0),
      getSystemIdleState: vi.fn(() => 'active'),
      getCurrentThermalState: vi.fn(() => 'nominal'),
    },
    systemPreferences: {
      ...makeEmitter(),
      getUserDefault: vi.fn(() => null),
      setUserDefault: vi.fn(),
      isDarkMode: vi.fn(() => false),
      getEffectiveAppearance: vi.fn(() => 'aqua'),
    },
    clipboard: {
      writeText: vi.fn(),
      readText: vi.fn(() => ''),
      writeHTML: vi.fn(),
      readHTML: vi.fn(() => ''),
      clear: vi.fn(),
      availableFormats: vi.fn(() => []),
    },
    screen: {
      ...makeEmitter(),
      getPrimaryDisplay: vi.fn(() => display),
      getAllDisplays: vi.fn(() => [display]),
      getCursorScreenPoint: vi.fn(() => ({ x: 0, y: 0 })),
      getDisplayNearestPoint: vi.fn(() => display),
      getDisplayMatching: vi.fn(() => display),
    },
    globalShortcut: {
      register: vi.fn(() => true),
      unregister: vi.fn(),
      unregisterAll: vi.fn(),
      isRegistered: vi.fn(() => false),
    },
    webFrameMain: {
      fromId: vi.fn(() => null),
      fromFrameToken: vi.fn(() => null),
    },
    net: {
      fetch: vi.fn(() => Promise.resolve(new Response(''))),
    },
    Notification: Object.assign(
      function Notification(this: Record<string, unknown>) {
        this.show = vi.fn();
        this.close = vi.fn();
        this.on = vi.fn();
        this.once = vi.fn();
      },
      { isSupported: vi.fn(() => true), remove: vi.fn() },
    ),
    ...moduleOverrides,
  };

  return electron as unknown as ElectronStub;
}

export interface LoggerStubOptions {
  /** Members of the logger `createLogger` returns, for a test that asserts on lines. */
  logger?: Record<string, unknown>;
  [member: string]: unknown;
}

/** Build the whole `@magic-apps/core/logger` module. */
export function makeLoggerStub(options: LoggerStubOptions = {}): Record<string, unknown> {
  const { logger = {}, ...moduleOverrides } = options;

  return {
    createLogger: vi.fn(() => ({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      ...logger,
    })),
    initLogging: vi.fn(),
    logStartupBanner: vi.fn(),
    logDisplayEnvironment: vi.fn(),
    logDirectory: vi.fn(() => os.tmpdir()),
    logFilePath: vi.fn(() => `${os.tmpdir()}/main.log`),
    redactText: (text: string) => text,
    redactUrl: (url: string) => url,
    redactValue: (value: unknown) => value,
    installCrashHandlers: vi.fn(),
    ...moduleOverrides,
  };
}
