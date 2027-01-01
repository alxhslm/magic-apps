import { layoutCalendarView, type ViewBounds } from '../../lib/window-layout.js';
import {
  CONTENT_ANIMATION_DEFAULT_MS,
  CONTENT_ANIMATION_FRAME_MS,
  WINDOW_ANIMATION_SETTLE_MS,
  contentResizeFrame,
} from '../../lib/window-animation.js';

/**
 * window-animation.ts
 *
 * The window and content resize animation of Magical's main window, driven on
 * its own timers so an account view holds one frozen bounds value while the
 * Cocoa frame expands or shrinks and its width is interpolated across an
 * in-place sidebar slide.
 *
 * The geometry and timing live in `lib/window-animation.ts`; everything here
 * is the timeline. What a view is and when the window is gone is read through
 * the port, so this can be driven with a fake view and a fake clock.
 */
export interface WindowAnimationPort {
  /** Whether the main window has gone, so a late frame must draw nothing. */
  windowIsGone(): boolean;
  /** The window's current content size, `[width, height]`. */
  getContentSize(): number[];
  /** Whether the companion sidebar is currently shown. */
  sidebarVisible(): boolean;
  /** Applies one bounds value to every live account view. */
  applyBounds(bounds: ViewBounds, guardAlive: boolean): void;
}

export class WindowAnimationController {
  private windowAnimationTarget: { targetWidth: number; sidebarVisible: boolean } | null = null;
  private windowAnimationTimer: NodeJS.Timeout | null = null;
  private contentAnimationTimer: NodeJS.Timeout | null = null;

  constructor(private readonly port: WindowAnimationPort) {}

  private cancelContentAnimation(): void {
    if (this.contentAnimationTimer) {
      clearInterval(this.contentAnimationTimer);
      this.contentAnimationTimer = null;
    }
  }

  /** Stops every timer this controller holds. Used when the renderers all go away. */
  public cancelAll(): void {
    this.cancelContentAnimation();
    if (this.windowAnimationTimer) {
      clearTimeout(this.windowAnimationTimer);
      this.windowAnimationTimer = null;
      this.windowAnimationTarget = null;
    }
  }

  /**
   * Freezes Calendar bounds during Cocoa window expand/shrink animations so the
   * WebContentsView stays rock-solid instead of thrashing through intermediate widths.
   */
  public beginWindowAnimation(targetWidth: number, sidebarVisible: boolean): void {
    this.cancelContentAnimation();
    this.windowAnimationTarget = { targetWidth, sidebarVisible };

    if (this.windowAnimationTimer) {
      clearTimeout(this.windowAnimationTimer);
    }

    if (!sidebarVisible) {
      const [, height] = this.port.getContentSize();
      this.port.applyBounds(
        layoutCalendarView(targetWidth, height, { sidebarVisible: false }),
        false,
      );
    }

    this.windowAnimationTimer = setTimeout(() => {
      this.windowAnimationTarget = null;
      this.windowAnimationTimer = null;
      this.relayout();
    }, WINDOW_ANIMATION_SETTLE_MS);
  }

  /**
   * Resizes Calendar views smoothly across an in-place sidebar transition.
   *
   * When the window is already wide or fullscreen, the Cocoa window frame does
   * not expand or shrink. Instead, the native sidebar slides in or out over
   * 250 ms. Interpolating the WebContentsView width over the same duration
   * with the same cubic curve keeps Google Calendar resizing in lockstep with
   * the sidebar.
   */
  public animateContentResize(sidebarVisible: boolean, durationMs?: number): void {
    if (this.port.windowIsGone()) return;

    this.cancelContentAnimation();
    if (this.windowAnimationTimer) {
      clearTimeout(this.windowAnimationTimer);
      this.windowAnimationTimer = null;
      this.windowAnimationTarget = null;
    }

    const [contentWidth, contentHeight] = this.port.getContentSize();
    const startTime = Date.now();

    this.contentAnimationTimer = setInterval(() => {
      if (this.port.windowIsGone()) {
        this.cancelContentAnimation();
        return;
      }

      const step = contentResizeFrame(
        contentWidth,
        contentHeight,
        sidebarVisible,
        Date.now() - startTime,
        durationMs ?? CONTENT_ANIMATION_DEFAULT_MS,
      );
      this.port.applyBounds(step.bounds, true);

      if (step.finished) {
        this.cancelContentAnimation();
        this.relayout();
      }
    }, CONTENT_ANIMATION_FRAME_MS);
  }

  /**
   * Lays every account view out from the window's current content size and the
   * saved sidebar setting.
   *
   * Skipped while a window animation is holding bounds frozen, and cancels an
   * in-place content animation the same way the pre-animation layout did, so
   * any caller that needs a settled layout gets one.
   */
  public relayout(): void {
    if (this.port.windowIsGone()) return;
    if (this.windowAnimationTarget) return;

    this.cancelContentAnimation();

    const [width, height] = this.port.getContentSize();
    this.port.applyBounds(
      layoutCalendarView(width, height, { sidebarVisible: this.port.sidebarVisible() }),
      false,
    );
  }
}
