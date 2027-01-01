import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

// Native toolbar and sharing picker need the addon, which a suite does not have.
vi.mock('../../../src/main/native/native-toolbar.js', () => ({
  attachNativeToolbar: vi.fn(),
  updateNativeToolbarAccounts: vi.fn(),
  setNativeToolbarItemEnabled: vi.fn(),
  setNativeToolbarShareUrl: vi.fn(),
  showNativeSharingPicker: vi.fn(),
}));

vi.mock('@magic-apps/core/logger', async () => {
  const { makeLoggerStub } = await import('../../native-stubs.js');
  return makeLoggerStub({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } });
});

vi.mock('electron', async () => {
  const { makeElectronStub, makeWebContentsStub } = await import('../../native-stubs.js');
  return makeElectronStub({
    // A view on a thread; each case decides what the page and the URL answer.
    makeWebContents: ({ partition }) =>
      makeWebContentsStub({
        partition,
        url: 'https://mail.google.com/mail/u/0/#inbox',
        overrides: { executeJavaScript: vi.fn().mockResolvedValue(null) },
      }),
  });
});

import { BaseWindow, clipboard } from 'electron';
import { AccountsManager } from '../../../src/main/windows/accounts-manager.js';
import { SharePrintController } from '../../../src/main/windows/share-print.js';
import { showNativeSharingPicker } from '../../../src/main/native/native-toolbar.js';
import { makeFakeSettingsStore } from '../../helpers/fake-settings-store.js';
import { makeAccountStore } from '../../helpers/fake-accounts.js';

/**
 * A share has to hand out a link that opens on the recipient's phone, so it is
 * `googlegmail://` and never the view's own address. Getting the thread into that form needs
 * the thread's number, and Gmail spells it three ways depending on the thread and the route
 * that opened it, which is what these cases pin down.
 *
 * The address is set on the account so the `account` half of the link is covered rather than
 * left out by a fixture that happens to have no email.
 */

const ADDRESS = 'me@work.com';

/** The canonical reference Gmail draws in a thread's heading, whatever the hash says. */
const PERM_REF = 'thread-f:1876779786492597973';

function makeFixture(options: { accountEmail?: string } = {}): {
  manager: AccountsManager;
  sharePrint: SharePrintController;
} {
  const store = makeAccountStore();
  if (options.accountEmail !== undefined) store.list()[0].email = options.accountEmail;

  const win = new BaseWindow();
  const manager = new AccountsManager(win, '/mock/preload.js', makeFakeSettingsStore(), store);
  manager.initialize();
  const sharePrint = new SharePrintController({
    activeView: () => manager.getActiveWebContentsView(),
    activeAccount: () => manager.getActiveAccount(),
    accounts: () => manager.getAccounts(),
    mainWindow: () => win,
    preloadPath: () => '/mock/preload.js',
    viewForAccount: (accountId) => manager.getWebContentsViewForAccount(accountId),
    resolveActionAccount: (accountId) => accountId ?? manager.getActiveAccountId(),
  });
  return { manager, sharePrint };
}

function setUrl(manager: AccountsManager, url: string): void {
  const view = manager.getActiveWebContentsView();
  (view?.webContents.getURL as unknown as Mock).mockReturnValue(url);
}

function setPage(manager: AccountsManager, answer: unknown): void {
  const view = manager.getActiveWebContentsView();
  (view?.webContents.executeJavaScript as unknown as Mock).mockResolvedValue(answer);
}

const THREAD_HASH = 'https://mail.google.com/mail/u/0/#inbox/18fa24b91ac051';
/** The permalink form Gmail lands on when a thread is opened from a copied link. */
const THREAD_PERM_HASH = `https://mail.google.com/mail/u/0/#inbox/${PERM_REF}`;
const THREAD_OPAQUE_HASH = 'https://mail.google.com/mail/u/0/#inbox/FMfcgzGxT123456789';

describe('getShareableThreadLink', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('builds the link Gmail for iOS opens, from the id the page carries', () => {
    const { manager, sharePrint } = makeFixture({ accountEmail: ADDRESS });
    // The hash holds a legacy hex id here; the page carries the canonical reference.
    setUrl(manager, THREAD_HASH);
    setPage(manager, PERM_REF);

    return expect(sharePrint.getShareableThreadLink()).resolves.toBe(
      `googlegmail://conversation/?conversationID=${PERM_REF}&account=me%40work.com`,
    );
  });

  it('opens the conversation rather than a print or search view', () => {
    // The form iOS opens is the conversation, so the view's own route never leaks into it.
    const { manager, sharePrint } = makeFixture({ accountEmail: ADDRESS });
    setUrl(manager, 'https://mail.google.com/mail/u/0/#search/budget/1876779786492597973');
    setPage(manager, PERM_REF);

    return expect(sharePrint.getShareableThreadLink()).resolves.toContain(
      `conversationID=${PERM_REF}`,
    );
  });

  it('falls back to the id in the URL when the page cannot be asked', () => {
    // A view mid-teardown answers nothing; the permalink hash names the thread whole.
    const { manager, sharePrint } = makeFixture({ accountEmail: ADDRESS });
    setUrl(manager, THREAD_PERM_HASH);
    setPage(manager, null);

    return expect(sharePrint.getShareableThreadLink()).resolves.toBe(
      `googlegmail://conversation/?conversationID=${PERM_REF}&account=me%40work.com`,
    );
  });

  it('converts a legacy hex id from the URL into the number iOS wants', () => {
    const { manager, sharePrint } = makeFixture({ accountEmail: ADDRESS });
    setUrl(manager, THREAD_HASH);
    setPage(manager, null);

    // 18fa24b91ac051 is the same thread as 7030435072360529, spelled in hex.
    return expect(sharePrint.getShareableThreadLink()).resolves.toBe(
      'googlegmail://conversation/?conversationID=thread-f:7030435072360529&account=me%40work.com',
    );
  });

  it('hands out the https permalink when no form can be made into a conversation', () => {
    // An opaque id is a name for the thread rather than a number, so iOS cannot be handed
    // one. A browser address that opens the thread beats a link that opens nothing.
    const { manager, sharePrint } = makeFixture({ accountEmail: ADDRESS });
    setUrl(manager, THREAD_OPAQUE_HASH);
    setPage(manager, null);

    return expect(sharePrint.getShareableThreadLink()).resolves.toBe(THREAD_OPAQUE_HASH);
  });

  it('leaves the account out when the account has no captured address', () => {
    // `email` is filled in from the page once it settles, so early in a launch there is
    // none; the link still names the thread.
    const { manager, sharePrint } = makeFixture();
    setUrl(manager, THREAD_PERM_HASH);
    setPage(manager, PERM_REF);

    return expect(sharePrint.getShareableThreadLink()).resolves.toBe(
      `googlegmail://conversation/?conversationID=${PERM_REF}`,
    );
  });

  it('falls back to the URL when the page names no number', async () => {
    // `thread-a:r-…` is a page-drawn reference with no decimal in it, so the shared form
    // cannot use it. The URL's hex id still converts, and that is a link worth sending.
    const { manager, sharePrint } = makeFixture({ accountEmail: ADDRESS });
    setUrl(manager, THREAD_HASH);
    setPage(manager, 'thread-a:r-987654321012345');

    return expect(sharePrint.getShareableThreadLink()).resolves.toBe(
      'googlegmail://conversation/?conversationID=thread-f:7030435072360529&account=me%40work.com',
    );
  });

  it('gives nothing when the view is not on a thread', async () => {
    const { manager, sharePrint } = makeFixture({ accountEmail: ADDRESS });
    setUrl(manager, 'https://mail.google.com/mail/u/0/#inbox');

    await expect(sharePrint.getShareableThreadLink()).resolves.toBeNull();
  });
});

describe('getThreadAppLink', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('builds the local link, which no surface otherwise shows', () => {
    const { manager, sharePrint } = makeFixture({ accountEmail: ADDRESS });
    setUrl(manager, THREAD_HASH);
    setPage(manager, PERM_REF);

    return expect(sharePrint.getThreadAppLink()).resolves.toBe(
      `magimail://thread/${PERM_REF}?account=me%40work.com`,
    );
  });

  it('uses the id the page drew, so an opaque one still gets a link', () => {
    // The shared form cannot name a thread this way, which is why the app link keeps the
    // id as drawn rather than converting it to a number.
    const { manager, sharePrint } = makeFixture({ accountEmail: ADDRESS });
    setUrl(manager, THREAD_OPAQUE_HASH);
    setPage(manager, 'FMfcgzGxT123456789');

    return expect(sharePrint.getThreadAppLink()).resolves.toBe(
      'magimail://thread/FMfcgzGxT123456789?account=me%40work.com',
    );
  });

  it('describes the same thread as the shared link, from one read of the page', async () => {
    const { manager, sharePrint } = makeFixture({ accountEmail: ADDRESS });
    setUrl(manager, THREAD_HASH);
    setPage(manager, PERM_REF);

    const app = await sharePrint.getThreadAppLink();
    const shared = await sharePrint.getShareableThreadLink();

    expect(app).toContain(PERM_REF);
    expect(shared).toContain(PERM_REF);
  });

  it('gives nothing off a list view', async () => {
    const { manager, sharePrint } = makeFixture({ accountEmail: ADDRESS });
    setUrl(manager, 'https://mail.google.com/mail/u/0/#inbox');

    await expect(sharePrint.getThreadAppLink()).resolves.toBeNull();
  });
});

describe('the share surfaces', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('copies the scheme link, not the view address', async () => {
    const { manager, sharePrint } = makeFixture({ accountEmail: ADDRESS });
    setUrl(manager, THREAD_HASH);
    setPage(manager, PERM_REF);
    // A thread is open, so the action is enabled.
    (manager.getActiveWebContentsView()?.webContents.executeJavaScript as unknown as Mock)
      .mockResolvedValueOnce(PERM_REF)
      .mockResolvedValue(true);

    await sharePrint.copyActiveThreadLink();

    expect(clipboard.writeText).toHaveBeenCalledWith(
      `googlegmail://conversation/?conversationID=${PERM_REF}&account=me%40work.com`,
    );
  });

  it('opens the picker on the scheme link', async () => {
    const { manager, sharePrint } = makeFixture({ accountEmail: ADDRESS });
    setUrl(manager, THREAD_HASH);
    (manager.getActiveWebContentsView()?.webContents.executeJavaScript as unknown as Mock)
      .mockResolvedValueOnce(PERM_REF)
      .mockResolvedValue(true);

    await sharePrint.shareActiveThreadLink();

    expect(showNativeSharingPicker).toHaveBeenCalledWith(manager['mainWindow'], [
      `googlegmail://conversation/?conversationID=${PERM_REF}&account=me%40work.com`,
    ]);
  });

  it('copies the https address from Copy Web Link, for a recipient with neither app', () => {
    const { manager, sharePrint } = makeFixture({ accountEmail: ADDRESS });
    setUrl(manager, THREAD_HASH);

    sharePrint.copyActiveThreadWebLink();

    expect(clipboard.writeText).toHaveBeenCalledWith(THREAD_HASH);
  });

  it('copies the app link for a shortcut or a script', async () => {
    const { manager, sharePrint } = makeFixture({ accountEmail: ADDRESS });
    setUrl(manager, THREAD_HASH);
    setPage(manager, PERM_REF);

    await sharePrint.copyActiveThreadAppLink();

    expect(clipboard.writeText).toHaveBeenCalledWith(
      `magimail://thread/${PERM_REF}?account=me%40work.com`,
    );
  });

  it('does not write back a page read that finished after the selection moved', async () => {
    // The picker's link is resolved by asking the page, which is a round trip. A reply that
    // lands after the thread was closed must not put a link back on an item that has just
    // been cleared.
    const { setNativeToolbarShareUrl } = await import('../../../src/main/native/native-toolbar.js');
    const { manager } = makeFixture({ accountEmail: ADDRESS });
    let answer: (value: string | null) => void = () => {};
    const view = manager.getActiveWebContentsView();
    (view?.webContents.executeJavaScript as unknown as Mock).mockImplementationOnce(
      () => new Promise<string | null>((resolve) => (answer = resolve)),
    );
    setUrl(manager, THREAD_HASH);

    manager.updateToolbarActionState(THREAD_HASH);
    // The user closes the thread before the page answers.
    setUrl(manager, 'https://mail.google.com/mail/u/0/#inbox');
    manager.updateToolbarActionState('https://mail.google.com/mail/u/0/#inbox');
    vi.mocked(setNativeToolbarShareUrl).mockClear();

    // Let the page answer, then drain the microtask queue the `.then` sits behind.
    answer(PERM_REF);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(setNativeToolbarShareUrl).not.toHaveBeenCalled();
  });

  it('says nothing is selected rather than sharing an address off a list view', () => {
    const { manager, sharePrint } = makeFixture({ accountEmail: ADDRESS });
    setUrl(manager, 'https://mail.google.com/mail/u/0/#inbox');

    sharePrint.copyActiveThreadWebLink();

    expect(clipboard.writeText).not.toHaveBeenCalled();
  });
});
