import { describe, it, expect, beforeEach } from 'vitest';
import { updateDockBadge, getCurrentBadgeCount } from '../../../../src/main/owners/dock/dock.js';

const settingsStore = {
  loadSettings: () => ({ dockBadgeMode: 'allUnread' as const }),
};

describe('Magimail Dock Management', () => {
  beforeEach(() => {
    updateDockBadge(0, settingsStore);
  });

  it('initializes badge count at 0', () => {
    expect(getCurrentBadgeCount()).toBe(0);
  });

  it('updates current badge count on positive input', () => {
    updateDockBadge(7, settingsStore);
    expect(getCurrentBadgeCount()).toBe(7);
  });

  it('clamps negative badge count to 0', () => {
    updateDockBadge(-3, settingsStore);
    expect(getCurrentBadgeCount()).toBe(0);
  });
});
