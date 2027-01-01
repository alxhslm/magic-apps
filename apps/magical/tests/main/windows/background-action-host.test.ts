import { describe, it, expect, vi } from 'vitest';
import type { BaseWindow } from 'electron';
import type { AccountId } from '@magic-apps/core';
import type { ViewStub } from '../../native-stubs.js';
import { makeWebContentsStub } from '@magic-apps/core/testing';
import type { BackgroundActionHostPort } from '../../../src/main/windows/background-action-host.js';
import { BackgroundActionHost } from '../../../src/main/windows/background-action-host.js';

const ACCOUNT_A = 'account_a' as AccountId;
const ACCOUNT_B = 'account_b' as AccountId;

/** A mutable active-account answer, so a test can show a user switching. */
function makePort(active: { value: AccountId | undefined }) {
  const children = [] as unknown[];
  const mainWindow = {
    contentView: {
      children,
      addChildView: vi.fn((view: unknown, index?: number) => {
        if (typeof index === 'number') children.splice(index, 0, view);
        else children.push(view);
      }),
      removeChildView: vi.fn((view: unknown) => {
        const at = children.indexOf(view);
        if (at >= 0) children.splice(at, 1);
      }),
    },
    getContentSize: vi.fn(() => [1000, 800]),
    showInactive: vi.fn(),
    hide: vi.fn(),
  } as unknown as BaseWindow;
  const pool = {
    attachedSummary: vi.fn(() => 'attached: 1, accounts: [a]'),
    isWindowVisible: vi.fn(() => true),
    wakeForAction: vi.fn(),
    view: vi.fn(),
    isAccountLoaded: vi.fn(() => false),
    entries: vi.fn(() => []),
  };
  const port: BackgroundActionHostPort = {
    hasAccount: () => true,
    activeAccountId: () => active.value,
    viewMode: () => 'calendar' as const,
    viewFor: vi.fn(),
    openEditorWindow: vi.fn(() => true),
    mainWindow: () => mainWindow,
    pool: pool as unknown as BackgroundActionHostPort['pool'],
    switchTo: vi.fn(),
    keepAccountsOnSameDate: () => false,
    lastChipTimeframeFor: () => undefined,
    currentActiveRoute: () => undefined,
    navigateIfIdle: vi.fn(async () => true),
    hideWindow: vi.fn(),
    loadSettings: () => ({ sidebarVisible: true }),
  };
  return { port, mainWindow, pool };
}

function makeView(): ViewStub {
  return {
    webContents: makeWebContentsStub({}),
    setBounds: vi.fn(),
    setVisible: vi.fn(),
  } as unknown as ViewStub;
}

describe('the Magical background action host', () => {
  it('hides a view attached for a background action', () => {
    const active = { value: ACCOUNT_A };
    const { port, mainWindow, pool } = makePort(active);
    const host = new BackgroundActionHost(port);
    const viewB = makeView();

    const restore = (
      host as unknown as {
        attachForBackgroundAction: (v: ViewStub, id: AccountId) => () => void;
      }
    ).attachForBackgroundAction(viewB, ACCOUNT_B);

    expect(viewB.setVisible).toHaveBeenCalledWith(false);
    expect(mainWindow.contentView.children[0]).toBe(viewB);
    expect(viewB.setBounds).toHaveBeenCalled();
    expect(pool.attachedSummary).toHaveBeenCalled();

    restore();
    expect(viewB.setVisible).toHaveBeenCalledWith(true);
    expect(mainWindow.contentView.children).not.toContain(viewB);
  });

  it('shows a background-action view once it becomes the account on screen', () => {
    const active = { value: ACCOUNT_A };
    const { port, mainWindow } = makePort(active);
    const host = new BackgroundActionHost(port);
    const viewB = makeView();

    const restore = (
      host as unknown as {
        attachForBackgroundAction: (v: ViewStub, id: AccountId) => () => void;
      }
    ).attachForBackgroundAction(viewB, ACCOUNT_B);

    expect(viewB.setVisible).toHaveBeenCalledWith(false);

    active.value = ACCOUNT_B;
    restore();

    expect(viewB.setVisible).toHaveBeenCalledWith(true);
    expect(mainWindow.contentView.children).toContain(viewB);
  });

  it('runs two actions on the same account in order, not interleaved', async () => {
    const active = { value: ACCOUNT_A };
    const { port } = makePort(active);
    const host = new BackgroundActionHost(port);

    const order: string[] = [];
    const first = host.withActionLock(ACCOUNT_B, 'first', async () => {
      order.push('first:start');
      await new Promise((resolve) => setTimeout(resolve, 10));
      order.push('first:end');
      return 1;
    });
    const second = host.withActionLock(ACCOUNT_B, 'second', async () => {
      order.push('second');
      return 2;
    });

    await Promise.all([first, second]);
    expect(order).toEqual(['first:start', 'first:end', 'second']);
  });
});
