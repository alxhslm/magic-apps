import { app, screen, type BaseWindow, type Display } from 'electron';
import { createLogger } from './logger.js';
import { describeDisplay, describeWindow } from './window-diagnostics.js';

/**
 * Captures the failures a user cannot describe.
 *
 * `electron-log`'s own handler already covers `uncaughtException` and unhandled
 * rejections in Main. What it does not cover is a *child* process dying, and in
 * a suite this shape that is most of them: a renderer holding a mailbox, the
 * GPU process, a utility process. Those exits leave a blank pane and no other
 * trace, which is exactly the report that reads "it stopped working".
 *
 * Deliberately not `console-message`: the hosted web app's own renderer
 * logging is continuous and would bury everything here within a minute.
 */

const log = createLogger('Crash');

/**
 * How long the display has to stay quiet before a metrics burst is over.
 *
 * A display settling fires this hundreds of times, so a burst logs its first event and
 * then its last, with a count.
 */
const DISPLAY_SETTLE_QUIET_MS = 1000;

export interface CrashHandlerOptions {
  /**
   * Names the account a renderer belonged to, given its `webContents` id.
   *
   * Called at crash time rather than read once, because the accounts manager
   * does not exist yet when the handlers are installed.
   */
  describeRenderer?: (webContentsId: number) => string | undefined;
  /**
   * The main window, for display-change diagnostics and for restoring it after a
   * display change settles.
   *
   * Absent in an app that leaves a system hide alone; when supplied, a window that was
   * visible before a display change and is hidden by it is shown again once the display
   * is quiet.
   */
  window?: () => BaseWindow | null;
  /**
   * Why the main window is currently hidden.
   *
   * `system` for a hide the app did not request, and a named reason such as
   * `panel-action` when the app hid it itself. Only a system hide is undone by the
   * display-change recovery.
   */
  hiddenReason?: () => string | undefined;
}

export function installCrashHandlers(options: CrashHandlerOptions = {}): void {
  // A renderer going down takes one account's view with it. `reason` separates
  // a crash from an out-of-memory kill, which point at different bugs.
  app.on('render-process-gone', (_event, webContents, details) => {
    const { reason, exitCode } = details;
    // The report is "one of my accounts went blank", so which one is the first
    // thing the log has to answer.
    const account = options.describeRenderer?.(webContents.id);
    const whose = account ? ` account=${account}` : '';
    const message = `Renderer gone:${whose} reason=${reason} exitCode=${exitCode}`;
    // A clean exit during teardown is not a crash.
    if (reason === 'clean-exit') log.info(message);
    else log.error(message);
  });

  // GPU and utility processes. A GPU crash shows up as vibrancy or rendering
  // artefacts the user reports as "it looks wrong", with no obvious cause.
  app.on('child-process-gone', (_event, details) => {
    const { type, reason, exitCode, name, serviceName } = details;
    const label = name || serviceName || type;
    const message = `Child process gone: ${label} reason=${reason} exitCode=${exitCode}`;
    if (reason === 'clean-exit') log.info(message);
    else log.error(message);
  });

  // A window that stops presenting leaves no trace of its own, and a display that
  // came, went or changed resolution is one of the few things that can cause it. The
  // record is what dates the next occurrence against the rest of the log.
  //
  // Deferred, because this runs at module load in both apps and `screen` throws
  // before the app is ready.
  void app.whenReady().then(() => {
    const describeWindowNow = () => {
      if (!options.window) return '';
      const window = options.window();
      const hiddenReason = options.hiddenReason?.();
      return ` ${describeWindow(window, { hiddenReason })}`;
    };

    // Any display event can leave a window hidden, so recovery watches all three and
    // waits for the same quiet period the metrics burst uses. The window's state is
    // captured on the first event, before the hide it is meant to undo.
    let restoreState:
      { window: BaseWindow | null; wasVisible: boolean; wasFocused: boolean } | undefined;
    let restoreTimer: ReturnType<typeof setTimeout> | undefined;

    const settleDisplayChange = () => {
      restoreTimer = undefined;
      const state = restoreState;
      restoreState = undefined;
      if (!state || !state.wasVisible || !state.window) return;
      const window = state.window;
      if (options.window?.() !== window) return;
      if (read(() => window.isDestroyed(), false)) return;
      if (read(() => window.isVisible(), false)) return;
      const hiddenReason = options.hiddenReason?.() ?? 'system';
      if (hiddenReason !== 'system') return;
      log.info(
        `Restoring main window after display change settled (wasFocused=${state.wasFocused})`,
      );
      if (state.wasFocused) {
        window.show();
        window.focus();
      } else if (typeof window.showInactive === 'function') {
        window.showInactive();
      } else {
        window.show();
      }
    };

    const noteDisplayChange = () => {
      if (!options.window) return;
      if (!restoreState) {
        const window = options.window();
        restoreState = {
          window,
          wasVisible: window ? read(() => window.isVisible(), false) : false,
          wasFocused: window ? read(() => window.isFocused(), false) : false,
        };
      }
      if (restoreTimer) clearTimeout(restoreTimer);
      restoreTimer = setTimeout(settleDisplayChange, DISPLAY_SETTLE_QUIET_MS);
      restoreTimer.unref?.();
    };

    screen.on('display-added', (_event?: unknown, display?: Display) => {
      log.info(`Display added ${describeDisplay(display)}`);
      noteDisplayChange();
    });
    screen.on('display-removed', (_event?: unknown, display?: Display) => {
      log.info(`Display removed ${describeDisplay(display)}`);
      noteDisplayChange();
    });

    let burst:
      | {
          count: number;
          startedAt: number;
          lastAt: number;
          lastDetail: string;
          timer?: ReturnType<typeof setTimeout>;
        }
      | undefined;

    const endBurst = () => {
      if (!burst) return;
      const { count, startedAt, lastAt, lastDetail } = burst;
      burst = undefined;
      if (count > 1) {
        log.info(`Display metrics changed ×${count} over ${lastAt - startedAt}ms: ${lastDetail}`);
      }
    };

    screen.on(
      'display-metrics-changed',
      (_event?: unknown, display?: Display, changedMetrics?: string[]) => {
        const metrics =
          Array.isArray(changedMetrics) && changedMetrics.length > 0 ? changedMetrics : ['unknown'];
        const detail = `metrics=${metrics.join(',')} ${describeDisplay(display)}${describeWindowNow()}`;
        noteDisplayChange();
        // Dock and menu bar animations fire bursts of workArea-only changes; keep
        // resolution, scale and bounds changes at info as the crash breadcrumb.
        if (metrics.every((metric) => metric === 'workArea')) {
          log.debug?.(`Display workArea changed: ${detail}`);
          return;
        }
        const now = Date.now();
        if (burst) {
          if (burst.timer) clearTimeout(burst.timer);
          burst.count += 1;
          burst.lastAt = now;
          burst.lastDetail = detail;
        } else {
          log.info(`Display metrics changed: ${detail}`);
          burst = { count: 1, startedAt: now, lastAt: now, lastDetail: detail };
        }
        burst.timer = setTimeout(endBurst, DISPLAY_SETTLE_QUIET_MS);
        // A pending summary must not hold the app open on quit.
        burst.timer.unref?.();
      },
    );
  });
}

function read<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}
