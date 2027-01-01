import { TITLEBAR_HEIGHT } from './constants.js';
import { SIDEBAR_WIDTH, type ViewBounds } from './window-layout.js';

/**
 * window-animation.ts
 *
 * The pure geometry and timing of Magical's two window animations, so the
 * controller that owns the timers can pin them without a window or a view.
 *
 * The window expand/shrink case matches Cocoa's own animation: during it the
 * account view keeps one frozen bounds value rather than thrashing through
 * intermediate widths, and `WINDOW_ANIMATION_SETTLE_MS` is how long until the
 * views are re-laid out from settings.
 *
 * The in-place case matches the native sidebar's transition for a window too
 * wide to resize: the WebContentsView width follows the same cubic curve at
 * the same 16 ms rhythm the sidebar redraws on, interpolated by
 * `contentResizeFrame`.
 */

/** How long Cocoa's window expand/shrink animation takes before the views settle. */
export const WINDOW_ANIMATION_SETTLE_MS = 280;

/** The fixed rhythm the content-resize interpolation advances at. */
export const CONTENT_ANIMATION_FRAME_MS = 16;

/** The native sidebar slide duration the content-resize interpolation mirrors. */
export const CONTENT_ANIMATION_DEFAULT_MS = 250;

/** The cubic ease-in-out curve Cocoa's sidebar slide uses, normalised to [0, 1]. */
export function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

/** The width to draw at a point along an eased transition, rounded to a whole pixel. */
export function interpolatedWidth(startWidth: number, endWidth: number, progress: number): number {
  return Math.round(startWidth + (endWidth - startWidth) * progress);
}

export interface ContentResizeStep {
  /** The view bounds to draw this frame. */
  bounds: ViewBounds;
  /** Whether the transition has finished, so the caller can stop drawing. */
  finished: boolean;
}

/**
 * The bounds an account view should hold at one point in the content-resize
 * animation.
 *
 * Expanding (sidebar leaving) starts collapsed and grows to full width;
 * collapsing does the opposite. `requestedDurationMs` is clamped to at least
 * a millisecond, because a zero duration would divide by nothing.
 */
export function contentResizeFrame(
  contentWidth: number,
  contentHeight: number,
  sidebarVisible: boolean,
  elapsedMs: number,
  requestedDurationMs: number,
): ContentResizeStep {
  const collapsedWidth = Math.max(0, contentWidth - SIDEBAR_WIDTH);
  const expandedWidth = contentWidth;
  const startWidth = sidebarVisible ? expandedWidth : collapsedWidth;
  const endWidth = sidebarVisible ? collapsedWidth : expandedWidth;

  const duration = Math.max(1, requestedDurationMs);
  const t = Math.min(1, Math.max(0, elapsedMs / duration));
  const width = interpolatedWidth(startWidth, endWidth, easeInOutCubic(t));

  return {
    bounds: {
      x: 0,
      y: TITLEBAR_HEIGHT,
      width,
      height: Math.max(0, contentHeight - TITLEBAR_HEIGHT),
    },
    finished: t >= 1,
  };
}
