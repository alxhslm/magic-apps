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

beforeEach(() => {
  handlers.clear();
  displayHandlers.clear();
  vi.clearAllMocks();
  // A test that settles a display with fake timers must not leave them installed.
  vi.useRealTimers();
  installCrashHandlers();
});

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
  it('records a display that came, went or changed metrics', async () => {
    await Promise.resolve();

    for (const event of ['display-added', 'display-removed', 'display-metrics-changed']) {
      const handler = displayHandlers.get(event);
      if (!handler) throw new Error(`no display handler registered for ${event}`);
      handler();
    }

    expect(logInfo).toHaveBeenCalledWith('Display added');
    expect(logInfo).toHaveBeenCalledWith('Display removed');
    expect(logInfo).toHaveBeenCalledWith('Display metrics changed');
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

    handler();
    for (let i = 0; i < 99; i += 1) {
      vi.advanceTimersByTime(50);
      handler();
    }
    expect(logInfo).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(logInfo).toHaveBeenCalledTimes(2);
    expect(logInfo).toHaveBeenLastCalledWith('Display metrics changed ×100 over 4950ms');
  });

  it('says nothing more when one event is all there was', async () => {
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(0);
    const handler = displayHandlers.get('display-metrics-changed');
    if (!handler) throw new Error('no display handler registered for display-metrics-changed');

    handler();
    await vi.advanceTimersByTimeAsync(5000);

    expect(logInfo).toHaveBeenCalledTimes(1);
    expect(logInfo).toHaveBeenCalledWith('Display metrics changed');
  });

  it('ignores workArea-only changes at info level', async () => {
    await Promise.resolve();
    const handler = displayHandlers.get('display-metrics-changed');
    if (!handler) throw new Error('no display handler registered for display-metrics-changed');

    handler({}, {}, ['workArea']);
    expect(logInfo).not.toHaveBeenCalled();

    handler({}, {}, ['workArea', 'bounds']);
    expect(logInfo).toHaveBeenCalledWith('Display metrics changed');
  });
});
