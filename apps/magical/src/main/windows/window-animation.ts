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
 * Drives the window and content resize animations on timers, reading the
 * window, sidebar and views through its port. The geometry and timing live in
 * `lib/window-animation.ts`.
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

  /** Freezes Calendar bounds during a Cocoa window expand/shrink, then settles once it ends. */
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

  /** Interpolates the account-view width in step with an in-place sidebar slide. */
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
   * Lays every account view out from the current content size and the saved
   * sidebar setting, cancelling any in-place content animation.
   *
   * Skipped while a window animation holds the bounds frozen.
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
