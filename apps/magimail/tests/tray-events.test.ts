import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handleTrayEvent, type TrayEventHandlerDeps } from '../src/menubar-manager.js';
import type { Mock } from 'vitest';

/**
 * The popover is reachable with no window behind it, so every tray event that acts on mail asks
 * for what it needs. Triage routes instead of asking for a window — the direct write is tried
 * first, and only one that cannot land builds a background window — while anything that asks to
 * look at something raises one.
 */
describe('tray events ask for what they need', () => {
  let deps: TrayEventHandlerDeps;
  let ensureWindow: Mock<NonNullable<TrayEventHandlerDeps['ensureWindow']>>;
  let routeThreadAction: Mock<NonNullable<TrayEventHandlerDeps['routeThreadAction']>>;

  beforeEach(() => {
    ensureWindow = vi.fn<NonNullable<TrayEventHandlerDeps['ensureWindow']>>();
    routeThreadAction = vi
      .fn<NonNullable<TrayEventHandlerDeps['routeThreadAction']>>()
      .mockResolvedValue('ok');
    deps = {
      getMainWindow: () => null,
      getAccountsManager: () => null,
      ensureWindow,
      routeThreadAction,
      requestImmediatePoll: vi.fn(),
    };
  });

  it('routes a triage action rather than building a window for it', () => {
    expect(
      handleTrayEvent(
        'tray.threadAction',
        { accountId: 'acc', threadId: 'thread', action: 'archive' },
        deps,
      ),
    ).toBe(true);

    expect(routeThreadAction).toHaveBeenCalledWith('acc', 'thread', 'archive');
    expect(ensureWindow).not.toHaveBeenCalled();
  });

  it('raises the window for opening a thread', () => {
    handleTrayEvent('tray.showThread', { accountId: 'acc', threadId: 'thread' }, deps);

    expect(ensureWindow).toHaveBeenCalledWith('acc', { show: true });
  });

  it('raises the window for an account row, a compose and a search', () => {
    handleTrayEvent('tray.showAccount', { accountId: 'acc' }, deps);
    expect(ensureWindow).toHaveBeenLastCalledWith('acc', { show: true });

    handleTrayEvent('tray.compose', {}, deps);
    expect(ensureWindow).toHaveBeenLastCalledWith(undefined, { show: true });

    handleTrayEvent('tray.search', { query: 'dentist', accountId: 'acc' }, deps);
    expect(ensureWindow).toHaveBeenLastCalledWith('acc', { show: true });
  });

  it('drops a thread action or message request that names no account', () => {
    const sendMessages = vi.fn();
    const withMessages: TrayEventHandlerDeps = { ...deps, sendMessages };

    handleTrayEvent(
      'tray.threadAction',
      { accountId: '', threadId: 'thread', action: 'archive' },
      withMessages,
    );
    expect(routeThreadAction).not.toHaveBeenCalled();
    expect(ensureWindow).not.toHaveBeenCalled();

    handleTrayEvent('tray.getMessages', { accountId: '  ' }, withMessages);
    expect(sendMessages).not.toHaveBeenCalled();
  });

  it('does nothing when the deps predate the hook', () => {
    // Both hooks are optional, so a caller that has not been taught about them still gets the
    // old behaviour rather than a throw.
    const bare: TrayEventHandlerDeps = {
      getMainWindow: () => null,
      getAccountsManager: () => null,
    };

    expect(() =>
      handleTrayEvent(
        'tray.threadAction',
        { accountId: 'a', threadId: 't', action: 'trash' },
        bare,
      ),
    ).not.toThrow();
  });
});
