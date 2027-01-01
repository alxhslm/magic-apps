import { TOOLBAR_HEIGHT } from '@magic-apps/core';

/**
 * The rect a hidden account view is laid out at for the length of a background
 * action.
 *
 * Gmail renders no thread toolbar into a zero-sized viewport, so a woken view
 * that the user is not looking at is given the window's own content size,
 * offset down by the toolbar. The clamp keeps a tiny window from asking Gmail
 * for a negative height.
 */
export function backgroundActionBounds(
  width: number,
  height: number,
): { x: number; y: number; width: number; height: number } {
  return {
    x: 0,
    y: TOOLBAR_HEIGHT,
    width,
    height: Math.max(0, height - TOOLBAR_HEIGHT),
  };
}

/**
 * The rect a background-view action's undo sets, so the view stops contributing
 * to the window once the action hands control back to normal layout.
 */
export const BACKGROUND_ACTION_RESET_BOUNDS = {
  x: 0,
  y: 0,
  width: 0,
  height: 0,
} as const;
