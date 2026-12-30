import { screen, type BaseWindow, type Display } from 'electron';

/**
 * Names the display a metrics event belongs to.
 *
 * The id alone changes between reconnects; the internal/external flag and label are
 * what tell a reader whether the event came from the built-in panel or an external
 * display being attached or rearranged.
 */
export function describeDisplay(display: Partial<Display> | null | undefined): string {
  if (!display || typeof display !== 'object') return 'display(unknown)';
  const parts: string[] = [];
  if (typeof display.id === 'number') parts.push(`id=${display.id}`);
  if (typeof display.internal === 'boolean') {
    parts.push(display.internal ? 'internal' : 'external');
  }
  if (typeof display.label === 'string' && display.label.length > 0) {
    parts.push(`label=${JSON.stringify(display.label)}`);
  }
  return parts.length > 0 ? `display(${parts.join(', ')})` : 'display(unknown)';
}

export interface DescribeWindowOptions {
  /** Why the window is hidden, when the app or the system hid it. */
  hiddenReason?: string;
}

/**
 * Describes the main window's visibility and the display it belongs to.
 *
 * The display is read from the window's bounds rather than the event's display: a
 * hide that follows a metrics change is about the window, and a window on another
 * screen is the first thing to rule in or out.
 */
export function describeWindow(
  window: BaseWindow | null | undefined,
  options: DescribeWindowOptions = {},
): string {
  if (!window) return 'window(none)';
  const visible = read(() => window.isVisible(), false);
  const minimized = read(() => window.isMinimized(), false);
  const focused = read(() => window.isFocused(), false);
  const parts = [`visible=${visible}`, `minimized=${minimized}`, `focused=${focused}`];
  const bounds = read(() => window.getBounds(), undefined);
  if (bounds && typeof screen.getDisplayMatching === 'function') {
    const display = read(() => screen.getDisplayMatching(bounds), undefined);
    if (display && typeof display.id === 'number') parts.push(`onDisplay=${display.id}`);
  }
  if (!visible && options.hiddenReason) parts.push(`reason=${options.hiddenReason}`);
  return `window(${parts.join(', ')})`;
}

function read<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}
