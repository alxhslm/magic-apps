import { describe, it, expect } from 'vitest';
import { isDomActionsForced } from '../src/debug-flags.js';

describe('isDomActionsForced', () => {
  it('is off by default', () => {
    expect(isDomActionsForced(['node', 'main.js'], {})).toBe(false);
  });

  it('accepts the launch argument', () => {
    expect(isDomActionsForced(['node', 'main.js', '--force-dom-actions'], {})).toBe(true);
  });

  it('accepts the environment variable', () => {
    expect(isDomActionsForced(['node', 'main.js'], { MAGIC_APPS_FORCE_DOM_ACTIONS: '1' })).toBe(
      true,
    );
  });

  it('ignores any other value of the environment variable', () => {
    expect(isDomActionsForced(['node', 'main.js'], { MAGIC_APPS_FORCE_DOM_ACTIONS: '0' })).toBe(
      false,
    );
  });
});
