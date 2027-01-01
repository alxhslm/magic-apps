import { describe, it, expect } from 'vitest';
import {
  backgroundActionBounds,
  BACKGROUND_ACTION_RESET_BOUNDS,
} from '../../src/lib/background-action.js';

describe('backgroundActionBounds', () => {
  it('offsets the background view below the toolbar, keeping the window size', () => {
    expect(backgroundActionBounds(1000, 800)).toEqual({ x: 0, y: 52, width: 1000, height: 748 });
  });

  it('never asks Gmail for a negative height on a very short window', () => {
    expect(backgroundActionBounds(1000, 20)).toEqual({ x: 0, y: 52, width: 1000, height: 0 });
  });

  it('resets a released background view to a zero rect so it stops layout work', () => {
    expect(BACKGROUND_ACTION_RESET_BOUNDS).toEqual({ x: 0, y: 0, width: 0, height: 0 });
  });
});
