import { BaseWindow } from 'electron';
import { type AccountId, type ToolbarAccount, TOOLBAR_HEIGHT } from '@magic-apps/core';
import {
  type ActionHandler,
  loadAddon,
  loadedAddon,
  setActionHandler,
  toolbarManager,
} from './native-addon.js';
import { toolbarLabels } from '../../lib/toolbar-labels.js';
import { createLogger } from '@magic-apps/core/logger';

const log = createLogger('NativeToolbar');

export type { ToolbarAccount };

export function attachNativeToolbar(mainWindow: BaseWindow): void {
  const a = loadAddon();
  // Before attach, so the items AppKit builds carry their final labels. The
  // addon is a dylib, not a bundle, so it cannot read a String Catalog itself.
  toolbarManager.updateLabels(toolbarLabels());
  const handle = mainWindow.getNativeWindowHandle();
  a.attach(handle);
  mainWindow.setSheetOffset(TOOLBAR_HEIGHT);
}

export function detachNativeToolbar(): void {
  loadedAddon()?.detach();
}

export function updateNativeToolbarAccounts(
  accounts: ToolbarAccount[],
  activeAccountId: AccountId | undefined,
): void {
  loadedAddon()?.updateAccounts(
    JSON.stringify({
      accounts: accounts.map((a) => ({
        id: a.id,
        name: a.name,
        color: a.color,
        unreadCount: a.unreadCount,
        excludedByFocus: Boolean(a.excludedByFocus),
        disabledByFocus: Boolean(a.disabledByFocus),
        needsAuth: Boolean(a.needsAuth),
      })),
      activeAccountId,
    }),
  );
}

/** One row of the invitations dropdown. */
export interface ToolbarInvite {
  key: string;
  summary: string;
  /** The line under the title: when it starts, and which account it landed on. */
  detail: string;
  /** Arrived while the user was away and not yet read, which is what the badge counts. */
  isNew: boolean;
}

/**
 * Replaces the invitations dropdown wholesale.
 *
 * The full list goes over every time rather than a diff. It is a couple of dozen entries
 * at most, and a menu rebuilt from the same array that produced the badge cannot end up
 * disagreeing with it.
 */
export function updateNativeToolbarInvites(invites: ToolbarInvite[], count?: number): void {
  loadedAddon()?.updateInvites?.(JSON.stringify({ invites, count }));
}

export function onNativeToolbarAction(handler: ActionHandler): void {
  setActionHandler(handler);
}

export function runToolbarCustomization(): void {
  loadedAddon()?.runCustomization();
}

/** Reflects the ephemeral account date lock on the toolbar button. */
export function setNativeToolbarDateLock(enabled: boolean): void {
  try {
    loadAddon().setDateLock?.(enabled);
  } catch (err) {
    log.warn('setDateLock unavailable:', err);
  }
}

export function setNativeToolbarItemEnabled(itemId: string, enabled: boolean): void {
  try {
    const a = loadAddon();
    a.setItemEnabled?.(itemId, enabled);
  } catch (err) {
    log.warn('setItemEnabled unavailable:', err);
  }
}

/**
 * The items that drive the calendar grid and have nothing to do in Tasks.
 *
 * `< Today >` moves a period the Tasks canvas does not draw, and Google's search is an
 * event search, so neither has an answer to give there. Both dim in Tasks mode rather
 * than disappear, which keeps the toolbar's shape steady across a mode switch.
 */
const GRID_ITEM_IDS = ['navGroup', 'search'] as const;

/**
 * Reconfigures the toolbar for the mode the account on screen is in.
 *
 * Called from `onModeChanged` and on an account switch, because each account keeps its
 * own mode: moving from a Calendar account to a Tasks one has to dim the grid items
 * without a navigation having happened first.
 */
export function setNativeToolbarMode(mode: 'calendar' | 'tasks'): void {
  const enabled = mode === 'calendar';
  for (const id of GRID_ITEM_IDS) setNativeToolbarItemEnabled(id, enabled);
}

/**
 * Hand the native share picker the link it should offer.
 *
 * The picker asks its delegate for items synchronously when clicked, so the URL has to be
 * pushed across ahead of time. Pass an empty string to clear it, which is what leaves the
 * item dim rather than offering an event that has been closed.
 */
export function setNativeToolbarShareUrl(url: string): void {
  try {
    const a = loadAddon();
    a.setShareUrl?.(url);
  } catch (err) {
    log.warn('setShareUrl unavailable:', err);
  }
}

/**
 * Opens the macOS share sheet on `items`.
 *
 * `onFinished` runs once the service has read the items, or once the sheet closes with
 * nothing chosen. Magical shares a link and never a file, so no caller here passes one.
 */
export function showNativeSharingPicker(
  window: BaseWindow,
  items: string[],
  onFinished?: () => void,
): void {
  try {
    const a = loadAddon();
    if (typeof a.showSharingPicker !== 'function') {
      throw new Error('addon exports no showSharingPicker');
    }
    a.showSharingPicker(window.getNativeWindowHandle(), items, onFinished);
  } catch (err) {
    log.warn('showSharingPicker unavailable:', err);
  }
}
