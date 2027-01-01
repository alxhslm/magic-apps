import { describe, it, expect, vi } from 'vitest';
import type { BaseWindow } from 'electron';
import type { AccountId } from '@magic-apps/core';
import { makeWebContentsStub } from '@magic-apps/core/testing';
import type { BackgroundActionHostPort } from '../../../src/main/windows/background-action-host.js';
import { BackgroundActionHost } from '../../../src/main/windows/background-action-host.js';

const ACCOUNT_A = 'account_a' as AccountId;
const ACCOUNT_B = 'account_b' as AccountId;

/** A view whose attach state a test can assert on. */
function makeView() {
  return {
    webContents: makeWebContentsStub({}),
    setBounds: vi.fn(),
    setVisible: vi.fn(),
    setBackgroundColor: vi.fn(),
  };
}

function makePort(overrides: Partial<{ activeAccountId: () => AccountId | undefined }> = {}): {
  port: BackgroundActionHostPort;
  window: BaseWindow;
} {
  const window = makeWindow();
  const active = overrides.activeAccountId ?? (() => ACCOUNT_A);
  const port: BackgroundActionHostPort = {
    mainWindow: () => window,
    activeAccountId: active,
    wakeForAction: vi.fn(),
    attachedSummary: () => 'attached: 1, accounts: [a]',
    updateLayout: vi.fn(),
  };
  return { port, window };
}

function makeWindow(): BaseWindow {
  const children = [] as unknown[];
  return {
    children,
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
  } as unknown as BaseWindow;
}

describe('the Magimail background action host', () => {
  it('attaches a background view hidden at the bottom of the stack', () => {
    const { port, window } = makePort();
    const host = new BackgroundActionHost(port);
    const view = makeView();

    const restore = (
      host as unknown as {
        sizeForBackgroundAction: (v: typeof view, id: AccountId) => () => void;
      }
    ).sizeForBackgroundAction(view, ACCOUNT_B);

    expect(view.setVisible).toHaveBeenCalledWith(false);
    expect(window.contentView.children[0]).toBe(view);
    expect(view.setBounds).toHaveBeenCalledWith({
      x: 0,
      y: 52,
      width: 1000,
      height: 748,
    });

    restore();
    expect(view.setVisible).toHaveBeenCalledWith(true);
    expect(window.contentView.children).not.toContain(view);
    expect(view.setBounds).toHaveBeenCalledWith({ x: 0, y: 0, width: 0, height: 0 });
  });

  it('does nothing for the account already on screen and attached', () => {
    const { port, window } = makePort();
    const host = new BackgroundActionHost(port);
    const view = makeView();
    window.contentView.removeChildView = vi.fn();
    // The active account is already a child of the window.
    (window.contentView.children as unknown[]).push(view);

    const restore = (
      host as unknown as {
        sizeForBackgroundAction: (v: typeof view, id: AccountId) => () => void;
      }
    ).sizeForBackgroundAction(view, ACCOUNT_A);

    expect(restore).toBeTypeOf('function');
    expect(window.contentView.removeChildView).not.toHaveBeenCalled();
    restore();
  });

  it('hands a background view over to normal layout once it becomes the account on screen', () => {
    const { port, window } = makePort();
    const host = new BackgroundActionHost(port);
    const view = makeView();

    const restore = (
      host as unknown as {
        sizeForBackgroundAction: (v: typeof view, id: AccountId) => () => void;
      }
    ).sizeForBackgroundAction(view, ACCOUNT_B);

    expect(window.contentView.children[0]).toBe(view);

    // The user switched to the account while the action ran.
    (port.activeAccountId as () => AccountId) = () => ACCOUNT_B;
    restore();

    expect(view.setVisible).toHaveBeenCalledWith(true);
    expect(port.updateLayout).toHaveBeenCalledTimes(1);
    expect(window.contentView.children).toContain(view);
  });
});
