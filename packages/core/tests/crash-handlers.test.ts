import { describe, it, expect, vi, beforeEach } from 'vitest';

type Handler = (...args: unknown[]) => void;

const { logInfo, logError } = vi.hoisted(() => ({
  logInfo: vi.fn(),
  logError: vi.fn(),
}));

// The default `app.whenReady` resolves straight away: the real `screen` cannot be
// read before the app is ready, so the module defers its listeners to that promise.
vi.mock('electron', async () => {
  const { makeElectronStub } = await import('./stubs.js');
  return makeElectronStub();
});

vi.mock('../src/logger.js', async () => {
  const { makeLoggerStub } = await import('./stubs.js');
  return makeLoggerStub({ logger: { info: logInfo, error: logError } });
});

const { installCrashHandlers } = await import('../src/crash-handlers.js');
const { app, screen } = await import('electron');

const handlers = (app as unknown as { handlers: Map<string, Handler> }).handlers;
const displayHandlers = (screen as unknown as { handlers: Map<string, Handler> }).handlers;

/**
 * These are the events behind "it stopped working": a pane goes blank, or the
 * window renders wrong, and nothing else in the app records why.
 */

function fire(event: string, ...args: unknown[]) {
  const handler = handlers.get(event);
  if (!handler) throw new Error(`no handler registered for ${event}`);
  handler(...args);
}

beforeEach(async () => {
  handlers.clear();
  displayHandlers.clear();
  vi.clearAllMocks();
  // A test that settles a display with fake timers must not leave them installed.
  vi.useRealTimers();
  installCrashHandlers();
  await Promise.resolve();
  vi.mocked(app.isHidden).mockReturnValue(false);
});

const DISPLAY = { id: 2, label: 'Studio Display', internal: false };

interface WindowHarness {
  window: Record<string, unknown>;
  setVisible: (visible: boolean) => void;
  show: ReturnType<typeof vi.fn>;
  showInactive: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>;
}

function makeWindow(
  options: { visible?: boolean; focused?: boolean; minimized?: boolean } = {},
): WindowHarness {
  let visible = options.visible ?? true;
  let focused = options.focused ?? true;
  const minimized = options.minimized ?? false;
  const show = vi.fn(() => {
    visible = true;
    focused = true;
  });
  const showInactive = vi.fn(() => {
    visible = true;
  });
  const focus = vi.fn(() => {
    focused = true;
  });
  const window = {
    isVisible: vi.fn(() => visible),
    isMinimized: vi.fn(() => minimized),
    isFocused: vi.fn(() => focused),
    isDestroyed: vi.fn(() => false),
    getBounds: vi.fn(() => ({ x: 0, y: 0, width: 1200, height: 800 })),
    show,
    showInactive,
    focus,
  };
  return {
    window,
    setVisible: (next) => {
      visible = next;
    },
    show,
    showInactive,
    focus,
  };
}

async function installWithWindow(harness: WindowHarness, hiddenReason?: () => string) {
  displayHandlers.clear();
  handlers.clear();
  logInfo.mockClear();
  installCrashHandlers({
    window: () => harness.window as never,
    hiddenReason,
  });
  await Promise.resolve();
}

describe('renderer crashes', () => {
  it('records the reason and exit code at error level', () => {
    fire('render-process-gone', {}, {}, { reason: 'crashed', exitCode: 133 });
    expect(logError).toHaveBeenCalledWith('Renderer gone: reason=crashed exitCode=133');
  });

  it('distinguishes an out-of-memory kill, which is a different bug', () => {
    fire('render-process-gone', {}, {}, { reason: 'oom', exitCode: 0 });
    expect(logError).toHaveBeenCalledWith('Renderer gone: reason=oom exitCode=0');
  });

  it('does not cry crash over an ordinary teardown', () => {
    // Every window close would otherwise land an error in the log.
    fire('render-process-gone', {}, {}, { reason: 'clean-exit', exitCode: 0 });
    expect(logError).not.toHaveBeenCalled();
    expect(logInfo).toHaveBeenCalledWith('Renderer gone: reason=clean-exit exitCode=0');
  });
});

describe('child process crashes', () => {
  it('names the process that died', () => {
    fire('child-process-gone', {}, { type: 'GPU', reason: 'crashed', exitCode: 5 });
    expect(logError).toHaveBeenCalledWith('Child process gone: GPU reason=crashed exitCode=5');
  });

  it('prefers the specific name over the generic type', () => {
    fire(
      'child-process-gone',
      {},
      {
        type: 'Utility',
        name: 'Network Service',
        reason: 'launch-failed',
        exitCode: 1,
      },
    );
    expect(logError).toHaveBeenCalledWith(
      'Child process gone: Network Service reason=launch-failed exitCode=1',
    );
  });

  it('does not cry crash over an ordinary teardown', () => {
    fire('child-process-gone', {}, { type: 'GPU', reason: 'clean-exit', exitCode: 0 });
    expect(logError).not.toHaveBeenCalled();
  });
});

describe('what is deliberately not captured', () => {
  it('leaves renderer console messages alone', () => {
    // Gmail logs continuously; capturing it would bury everything above.
    expect(handlers.has('console-message')).toBe(false);
  });
});

describe('display changes', () => {
  /**
   * Registered on ready rather than at install time, because `screen` throws before
   * the app is ready and this module loads before then in both apps.
   */
  it('records a display that came, went or changed metrics, with its identity and metrics', async () => {
    for (const event of ['display-added', 'display-removed', 'display-metrics-changed']) {
      const handler = displayHandlers.get(event);
      if (!handler) throw new Error(`no display handler registered for ${event}`);
      handler({}, DISPLAY, ['bounds', 'workArea']);
    }

    expect(logInfo).toHaveBeenCalledWith('Display added display(id=2, external)');
    expect(logInfo).toHaveBeenCalledWith('Display removed display(id=2, external)');
    expect(logInfo).toHaveBeenCalledWith(
      'Display metrics changed: metrics=bounds,workArea display(id=2, external)',
    );
  });

  it('includes the window visibility, display and hidden reason when the app supplies a window', async () => {
    vi.useFakeTimers();
    const harness = makeWindow({ visible: true, focused: true });
    await installWithWindow(harness, () => 'system');
    const handler = displayHandlers.get('display-metrics-changed');
    if (!handler) throw new Error('no display handler registered for display-metrics-changed');

    handler({}, DISPLAY, ['bounds']);
    expect(logInfo).toHaveBeenCalledWith(
      'Display metrics changed: metrics=bounds display(id=2, external) ' +
        'window(visible=true, minimized=false, focused=true, onDisplay=1)',
    );

    logInfo.mockClear();
    harness.setVisible(false);
    handler({}, DISPLAY, ['bounds']);
    await vi.advanceTimersByTimeAsync(1000);
    expect(logInfo).toHaveBeenCalledWith(
      'Display metrics changed ×2 over 0ms: metrics=bounds display(id=2, external) ' +
        'window(visible=false, minimized=false, focused=true, onDisplay=1, reason=system)',
    );
  });

  /**
   * A display settling fires the event about eleven times a second for seconds at a
   * time. A line each buries the log; a count and a span carry more than they did.
   */
  it('reports a burst once when it ends, with how many arrived and over how long', async () => {
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(0);
    const handler = displayHandlers.get('display-metrics-changed');
    if (!handler) throw new Error('no display handler registered for display-metrics-changed');

    handler({}, DISPLAY, ['bounds']);
    for (let i = 0; i < 99; i += 1) {
      vi.advanceTimersByTime(50);
      handler({}, DISPLAY, ['bounds']);
    }
    expect(logInfo).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(logInfo).toHaveBeenCalledTimes(2);
    expect(logInfo).toHaveBeenLastCalledWith(
      'Display metrics changed ×100 over 4950ms: metrics=bounds display(id=2, external)',
    );
  });

  it('says nothing more when one event is all there was', async () => {
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(0);
    const handler = displayHandlers.get('display-metrics-changed');
    if (!handler) throw new Error('no display handler registered for display-metrics-changed');

    handler({}, DISPLAY, ['bounds']);
    await vi.advanceTimersByTimeAsync(5000);

    expect(logInfo).toHaveBeenCalledTimes(1);
    expect(logInfo).toHaveBeenCalledWith(
      'Display metrics changed: metrics=bounds display(id=2, external)',
    );
  });

  it('ignores workArea-only changes at info level', async () => {
    await Promise.resolve();
    const handler = displayHandlers.get('display-metrics-changed');
    if (!handler) throw new Error('no display handler registered for display-metrics-changed');

    handler({}, DISPLAY, ['workArea']);
    expect(logInfo).not.toHaveBeenCalled();

    handler({}, DISPLAY, ['workArea', 'bounds']);
    expect(logInfo).toHaveBeenCalledWith(
      'Display metrics changed: metrics=workArea,bounds display(id=2, external)',
    );
  });
});

describe('display-change recovery', () => {
  async function fireMetrics(harness: WindowHarness, hiddenReason?: () => string) {
    await installWithWindow(harness, hiddenReason);
    const handler = displayHandlers.get('display-metrics-changed');
    if (!handler) throw new Error('no display handler registered for display-metrics-changed');
    return handler;
  }

  it('restores a focused window hidden during a display change once it settles', async () => {
    vi.useFakeTimers();
    const harness = makeWindow({ visible: true, focused: true });
    const handler = await fireMetrics(harness, () => 'system');

    handler({}, DISPLAY, ['bounds']);
    harness.setVisible(false);
    await vi.advanceTimersByTimeAsync(1000);

    expect(harness.show).toHaveBeenCalledTimes(1);
    expect(harness.focus).toHaveBeenCalledTimes(1);
    expect(logInfo).toHaveBeenCalledWith(
      'Restoring main window after display change settled (wasFocused=true)',
    );
  });

  it('restores an unfocused window without taking focus', async () => {
    vi.useFakeTimers();
    const harness = makeWindow({ visible: true, focused: false });
    const handler = await fireMetrics(harness, () => 'system');

    handler({}, DISPLAY, ['bounds']);
    harness.setVisible(false);
    await vi.advanceTimersByTimeAsync(1000);

    expect(harness.showInactive).toHaveBeenCalledTimes(1);
    expect(harness.show).not.toHaveBeenCalled();
    expect(harness.focus).not.toHaveBeenCalled();
  });

  it('leaves a window that was already hidden alone', async () => {
    vi.useFakeTimers();
    const harness = makeWindow({ visible: false, focused: false });
    const handler = await fireMetrics(harness, () => 'system');

    handler({}, DISPLAY, ['bounds']);
    await vi.advanceTimersByTimeAsync(1000);

    expect(harness.show).not.toHaveBeenCalled();
    expect(harness.showInactive).not.toHaveBeenCalled();
  });

  it('does not undo a hide the app requested itself', async () => {
    vi.useFakeTimers();
    const harness = makeWindow({ visible: true, focused: true });
    let reason = 'system';
    const handler = await fireMetrics(harness, () => reason);

    handler({}, DISPLAY, ['bounds']);
    reason = 'panel-action';
    harness.setVisible(false);
    await vi.advanceTimersByTimeAsync(1000);

    expect(harness.show).not.toHaveBeenCalled();
    expect(harness.showInactive).not.toHaveBeenCalled();
  });

  it('leaves a window that stayed visible untouched', async () => {
    vi.useFakeTimers();
    const harness = makeWindow({ visible: true, focused: true });
    const handler = await fireMetrics(harness, () => 'system');

    handler({}, DISPLAY, ['bounds']);
    await vi.advanceTimersByTimeAsync(1000);

    expect(harness.show).not.toHaveBeenCalled();
    expect(harness.showInactive).not.toHaveBeenCalled();
  });

  it('also recovers after a workArea-only display change, which is not logged at info', async () => {
    vi.useFakeTimers();
    const harness = makeWindow({ visible: true, focused: true });
    const handler = await fireMetrics(harness, () => 'system');

    handler({}, DISPLAY, ['workArea']);
    harness.setVisible(false);
    await vi.advanceTimersByTimeAsync(1000);

    expect(logInfo).not.toHaveBeenCalledWith(expect.stringContaining('Display metrics changed'));
    expect(harness.show).toHaveBeenCalledTimes(1);
  });

  it('recovers after a display is added or removed', async () => {
    for (const event of ['display-added', 'display-removed']) {
      vi.useFakeTimers();
      const harness = makeWindow({ visible: true, focused: true });
      await installWithWindow(harness, () => 'system');
      const handler = displayHandlers.get(event);
      if (!handler) throw new Error(`no display handler registered for ${event}`);

      handler({}, DISPLAY);
      harness.setVisible(false);
      await vi.advanceTimersByTimeAsync(1000);

      expect(harness.show).toHaveBeenCalledTimes(1);
      vi.useRealTimers();
    }
  });

  it('does not restore a window that was minimised', async () => {
    vi.useFakeTimers();
    const harness = makeWindow({ visible: true, focused: true, minimized: true });
    const handler = await fireMetrics(harness, () => 'system');

    handler({}, DISPLAY, ['bounds']);
    harness.setVisible(false);
    await vi.advanceTimersByTimeAsync(1000);

    expect(harness.show).not.toHaveBeenCalled();
    expect(harness.showInactive).not.toHaveBeenCalled();
  });

  it('does not restore the window when the app was hidden with Cmd+H', async () => {
    vi.useFakeTimers();
    const harness = makeWindow({ visible: true, focused: true });
    const handler = await fireMetrics(harness, () => 'system');
    vi.mocked(app.isHidden).mockReturnValue(true);

    handler({}, DISPLAY, ['bounds']);
    harness.setVisible(false);
    await vi.advanceTimersByTimeAsync(1000);

    expect(harness.show).not.toHaveBeenCalled();
    expect(harness.showInactive).not.toHaveBeenCalled();
  });
});
