import type { AccountId } from '@magic-apps/core';
import { describe, it, expect, vi } from 'vitest';

/**
 * The route table's contract: `routeIncomingLink` answers `true` exactly when a route it
 * serves did something.
 *
 * `dispatchProtocolUrl` raises no window itself; it falls through to `openDeepLink` when the
 * answer is `false`. So a route that acts but answers `false` drops its link, and a link that
 * is going to be dropped answering `true` restores the defect this contract exists to stop:
 * the app coming forward onto a calendar it then does not move.
 */

const { chooseEventAccount } = vi.hoisted(() => ({ chooseEventAccount: vi.fn() }));

vi.mock('electron', async () => {
  const { makeElectronStub } = await import('../native-stubs.js');
  const electron = makeElectronStub();
  // A promise that never settles: the suite drives the launch pass itself, as Magimail's does.
  vi.mocked(electron.app.whenReady).mockReturnValue(new Promise(() => {}));
  return electron;
});

vi.mock('../../src/main/windows/account-picker.js', () => ({
  chooseEventAccount,
}));

// A route that opens a window reaches the native surfaces, which are a dylib a unit test has
// no way to load.
// Two accounts, so an event link naming none reaches the picker the cancelled-prompt case is
// about. Without a configured account there is nothing to open and the route does not claim it.
vi.mock('../../src/main/owners/accounts/accounts.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/main/owners/accounts/accounts.js')>();
  return {
    ...actual,
    loadAccounts: () => [
      {
        id: 'account_work' as AccountId,
        name: 'Work',
        partition: 'persist:magical_work',
        color: '#3b82f6',
      },
      {
        id: 'account_personal' as AccountId,
        name: 'Personal',
        partition: 'persist:magical_personal',
        color: '#a855f7',
      },
    ],
  };
});

vi.mock('../../src/main/native/native-addon.js', async () => {
  const { makeAddonStub } = await import('../native-stubs.js');
  return makeAddonStub();
});

vi.mock('../../src/main/native/native-toolbar.js', async () => {
  const { makeAddonStub } = await import('../native-stubs.js');
  void makeAddonStub;
  return {
    attachNativeToolbar: vi.fn(),
    onNativeToolbarAction: vi.fn(),
    runToolbarCustomization: vi.fn(),
    setNativeToolbarDateLock: vi.fn(),
    setNativeToolbarMode: vi.fn(),
    updateNativeToolbarAccounts: vi.fn(),
    updateNativeToolbarInvites: vi.fn(),
  };
});

vi.mock('../../src/main/owners/dock/dock.js', () => ({
  initDock: vi.fn(),
  updateDockBadge: vi.fn(),
}));

vi.mock('../../src/main/owners/focus-filter/focus-filter-manager.js', () => ({
  isAccountDisabledByFocus: vi.fn(() => false),
  isAccountSilencedByFocus: vi.fn(() => false),
  onFocusFilterChanged: vi.fn(),
  reloadFocusFilter: vi.fn(),
  startFocusFilterWatcher: vi.fn(),
  isFocusFilterActive: vi.fn(() => false),
  getSilencedCalendars: vi.fn(() => []),
}));

const { routeIncomingLink } = await import('../../src/main.js');

/** The parsed URL the dispatch passes in, so a case reads as the link it is. */
function route(url: string): Promise<boolean> {
  return routeIncomingLink(url, new URL(url));
}

describe('routeIncomingLink', () => {
  it('claims a route that reached its own handler', async () => {
    // `true` means the window was raised by the handler the route reached, not by the fall
    // through, so nothing is done twice.
    expect(await route('magical://open')).toBe(true);
    expect(await route('magical://tasks')).toBe(true);
    expect(await route('magical://search?q=dentist')).toBe(true);
    expect(await route('magical://create?text=Standup')).toBe(true);
  });

  it('leaves a day link to openDeepLink, which is what opens it', async () => {
    // A date has no branch of its own. `false` is not a failure here: it is what sends the link
    // to the code that opens a day, so the contract has one deliberate exception and it is this.
    expect(await route('magical://date?at=2026-09-15')).toBe(false);
  });

  it('claims a widget join link that names an event', async () => {
    expect(await route('magical://join?account=account_work&event=evt_meet')).toBe(true);
  });

  it('leaves a join link with no event to the fallback', async () => {
    expect(await route('magical://join?account=account_work')).toBe(false);
  });

  it('does not claim a route this build does not serve', async () => {
    // `false` is what stops the window coming forward for a link that is about to be dropped.
    expect(await route('magical://settings')).toBe(false);
    expect(await route('magical://')).toBe(false);
    // Another app's scheme: served by nobody, and not convertible to a route of ours.
    expect(await route('magimail://thread/abc')).toBe(false);
  });

  it('does not claim a served route whose parameter leaves it nothing to act on', async () => {
    // The route exists but cannot do anything with what it was handed, so nothing opens.
    expect(await route('magical://navigate?url=https%3A%2F%2Fevil.example%2F')).toBe(false);
    expect(await route('magical://import?file=relative.ics')).toBe(false);
    expect(await route('magical://subscribe')).toBe(false);
  });

  it('claims a cancelled account prompt, which is the route answering', async () => {
    // The user declining is not a miss. Falling through would re-resolve the account and open
    // the event in the active one, which is the account the user just declined.
    chooseEventAccount.mockResolvedValue(undefined);

    expect(
      await route('magical://event?eid=YWJjMTIzIG1lQGV4YW1wbGUuY29t&at=2026-09-15T09:00:00.000Z'),
    ).toBe(true);
  });
});
