import { describe, it, expect } from 'vitest';
import {
  CONTENT_ANIMATION_DEFAULT_MS,
  CONTENT_ANIMATION_FRAME_MS,
  WINDOW_ANIMATION_SETTLE_MS,
  contentResizeFrame,
  easeInOutCubic,
  interpolatedWidth,
} from '../../src/lib/window-animation.js';
import { SIDEBAR_WIDTH } from '../../src/lib/window-layout.js';
import { TITLEBAR_HEIGHT } from '../../src/lib/constants.js';

describe('window animation constants', () => {
  it('pins the timings the window and sidebar depend on', () => {
    expect(WINDOW_ANIMATION_SETTLE_MS).toBe(280);
    expect(CONTENT_ANIMATION_DEFAULT_MS).toBe(250);
    expect(CONTENT_ANIMATION_FRAME_MS).toBe(16);
  });
});

describe('easeInOutCubic', () => {
  it('starts and ends at the endpoints and eases through the middle', () => {
    expect(easeInOutCubic(0)).toBe(0);
    expect(easeInOutCubic(1)).toBe(1);
    expect(easeInOutCubic(0.5)).toBe(0.5);
    // Ease-in starts slower than linear, ease-out ends faster than linear.
    expect(easeInOutCubic(0.25)).toBeLessThan(0.25);
    expect(easeInOutCubic(0.25)).toBeGreaterThan(0);
    expect(easeInOutCubic(0.75)).toBeGreaterThan(0.75);
    expect(easeInOutCubic(0.75)).toBeLessThan(1);
  });
});

describe('interpolatedWidth', () => {
  it('rounds to a whole pixel and honours the progress', () => {
    expect(interpolatedWidth(1600, 1260, 0)).toBe(1600);
    expect(interpolatedWidth(1600, 1260, 1)).toBe(1260);
    expect(interpolatedWidth(1600, 1260, 0.5)).toBe(1430);
  });
});

describe('contentResizeFrame', () => {
  it('draws the expanded width first when the sidebar is leaving', () => {
    const first = contentResizeFrame(1600, 900, true, 0, 250);
    expect(first.bounds.width).toBe(1600);
    expect(first.bounds.height).toBe(900 - TITLEBAR_HEIGHT);
    expect(first.finished).toBe(false);
  });

  it('ends at the collapsed (minus sidebar) width once the duration passes', () => {
    const last = contentResizeFrame(1600, 900, true, 250, 250);
    expect(last.bounds.width).toBe(1600 - SIDEBAR_WIDTH);
    expect(last.finished).toBe(true);
  });

  it('interpolates opposite: collapsing starts collapsed and grows to full width', () => {
    const first = contentResizeFrame(1600, 900, false, 0, 250);
    const last = contentResizeFrame(1600, 900, false, 250, 250);
    expect(first.bounds.width).toBe(1600 - SIDEBAR_WIDTH);
    expect(last.bounds.width).toBe(1600);
  });

  it('is in the middle of the eased range halfway through', () => {
    const step = contentResizeFrame(1600, 900, true, 125, 250);
    expect(step.bounds.width).toBeGreaterThan(1600 - SIDEBAR_WIDTH);
    expect(step.bounds.width).toBeLessThan(1600);
    expect(step.finished).toBe(false);
  });

  it('clamps a zero duration so it still finishes without dividing by nothing', () => {
    const step = contentResizeFrame(1600, 900, true, 10, 0);
    expect(step.finished).toBe(true);
    expect(step.bounds.width).toBe(1600 - SIDEBAR_WIDTH);
  });
});
