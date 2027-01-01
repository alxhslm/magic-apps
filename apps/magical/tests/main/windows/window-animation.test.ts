import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TITLEBAR_HEIGHT } from '../../../src/lib/constants.js';
import { layoutCalendarView } from '../../../src/lib/window-layout.js';
import { WINDOW_ANIMATION_SETTLE_MS } from '../../../src/lib/window-animation.js';
import {
  WindowAnimationController,
  type WindowAnimationPort,
} from '../../../src/main/windows/window-animation.js';

const WIDTH = 1600;
const HEIGHT = 900;

interface Bound {
  x: number;
  y: number;
  width: number;
  height: number;
  guardAlive: boolean;
}

/** A port that records every bounds application, so the animation is observed as a list. */
function makeController(opts?: Partial<WindowAnimationPort>) {
  let windowIsGone = false;
  let sidebarVisible = true;
  const applied: Bound[] = [];
  const controller = new WindowAnimationController({
    windowIsGone: () => windowIsGone,
    getContentSize: () => [WIDTH, HEIGHT],
    sidebarVisible: () => sidebarVisible,
    applyBounds: (bounds, guardAlive) => applied.push({ ...bounds, guardAlive }),
    ...opts,
  });
  return {
    controller,
    applied,
    setGone: (gone: boolean) => {
      windowIsGone = gone;
    },
    setSidebar: (visible: boolean) => {
      sidebarVisible = visible;
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

describe('WindowAnimationController relayout', () => {
  it('lays every view out from the current content size and the sidebar setting', () => {
    const { controller, applied } = makeController();
    controller.relayout();
    expect(applied).toEqual([
      expect.objectContaining(layoutCalendarView(WIDTH, HEIGHT, { sidebarVisible: true })),
    ]);
  });

  it('draws nothing when the window is gone', () => {
    const { controller, applied, setGone } = makeController();
    setGone(true);
    controller.relayout();
    expect(applied).toHaveLength(0);
  });
});

describe('WindowAnimationController beginWindowAnimation', () => {
  it('freezes the views at the target width when the sidebar is leaving, then settles', () => {
    const { controller, applied } = makeController();

    controller.beginWindowAnimation(1500, false);

    // The sidebar has gone, so the view jumps to the target width immediately.
    expect(applied[0]).toMatchObject({
      x: 0,
      y: TITLEBAR_HEIGHT,
      width: 1500,
      guardAlive: false,
    });

    vi.advanceTimersByTime(WINDOW_ANIMATION_SETTLE_MS);

    // Once the frame settles, the views are re-laid out from settings: sidebar back on.
    expect(applied.at(-1)).toMatchObject(
      layoutCalendarView(WIDTH, HEIGHT, { sidebarVisible: true }),
    );
  });

  it('holds the previous layout while the sidebar is expanding, settling from settings', () => {
    const { controller, applied, setSidebar } = makeController();
    setSidebar(false);

    controller.beginWindowAnimation(1700, true);

    // Sidebar visible means nothing is frozen; only the settle re-lays out.
    expect(applied).toHaveLength(0);
    vi.advanceTimersByTime(WINDOW_ANIMATION_SETTLE_MS);
    // The settle re-lays out from the current sidebar setting (off), so full width.
    expect(applied).toEqual([
      expect.objectContaining(layoutCalendarView(WIDTH, HEIGHT, { sidebarVisible: false })),
    ]);
  });
});

describe('WindowAnimationController animateContentResize', () => {
  it('interpolates the width across the content animation without crashing views', () => {
    const { controller, applied } = makeController();

    controller.animateContentResize(true, 250);
    vi.advanceTimersByTime(128);

    const mid = applied.filter((a) => a.guardAlive).at(-1)!;
    expect(mid.width).toBeGreaterThan(WIDTH - 340);
    expect(mid.width).toBeLessThan(WIDTH);

    vi.advanceTimersByTime(150);
    expect(applied.at(-1)!.width).toBe(WIDTH - 340);
  });

  it('does nothing when the window is gone', () => {
    const { controller, applied, setGone } = makeController();
    setGone(true);
    controller.animateContentResize(true, 250);
    vi.advanceTimersByTime(300);
    expect(applied).toHaveLength(0);
  });
});

describe('WindowAnimationController cancellation', () => {
  it('stops the content animation on relayout, drawing nothing more', () => {
    const { controller, applied } = makeController();

    controller.animateContentResize(true, 250);
    vi.advanceTimersByTime(50);
    const before = applied.length;

    controller.relayout();
    const afterLayout = applied.length;
    expect(afterLayout).toBeGreaterThan(before);

    vi.advanceTimersByTime(300);
    expect(applied.length).toBe(afterLayout);
  });

  it('stops both timers on cancelAll', () => {
    const { controller, applied } = makeController();

    controller.animateContentResize(true, 250);
    controller.beginWindowAnimation(1700, true);
    controller.cancelAll();
    vi.advanceTimersByTime(400);

    // Only the beginWindowAnimation settle and content frames before the cancel remain.
    expect(applied).toHaveLength(0);
  });
});
