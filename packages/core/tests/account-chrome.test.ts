import { describe, it, expect, vi } from 'vitest';
import type { BaseWindow, WebContents, WebContentsView, WebFrameMain } from 'electron';
import { AccountChrome } from '../src/account-chrome.js';
import type { UiTranslator } from '../src/ui-strings.js';

/**
 * The rules both apps share around an account view: which account a launch opens on, the
 * offline page and its retry, the subframe walk, and learning the signed-in address.
 *
 * Everything is asserted against stand-ins: a view costs a renderer process, and none of
 * these rules need a page.
 */

const ACCOUNT_A = 'account_a';
const ACCOUNT_B = 'account_b';

interface FakeAccount {
  id: string;
  email?: string;
}

const t: UiTranslator = (key, params) => {
  switch (key) {
    case 'offline.title':
      return 'Offline';
    case 'offline.heading':
      return "You're offline";
    case 'offline.body':
      return `${params?.app} can't reach ${params?.service}.`;
    case 'offline.retry':
      return 'Try again';
    default:
      throw new Error(`unexpected key ${key}`);
  }
};

class FakeView {
  public closed = false;
  public urls: string[] = [];
  public url = 'https://example.test/inbox/1';
  public loadResult: Promise<void> = Promise.resolve();
  public executeResult: unknown = '';
  public readonly webContents = {
    isDestroyed: () => this.closed,
    getURL: () => this.url,
    loadURL: (url: string) => {
      this.urls.push(url);
      return this.loadResult;
    },
    executeJavaScript: vi.fn(() => Promise.resolve(this.executeResult)),
    mainFrame: null as unknown as WebFrameMain,
  };

  asView(): WebContentsView {
    return this as unknown as WebContentsView;
  }
}

interface Frame {
  url: string;
  destroyed: boolean;
  frames: Frame[];
  isDestroyed: () => boolean;
}

function makeFrame(url: string): Frame {
  const frame: Frame = {
    url,
    destroyed: false,
    frames: [],
    isDestroyed: () => frame.destroyed,
  };
  return frame;
}

function makeChrome(
  options: {
    accounts?: FakeAccount[];
    lastActiveAccountId?: string;
    isDark?: boolean;
    windowDestroyed?: boolean;
    activeAccountId?: string;
  } = {},
) {
  const accounts = options.accounts ?? [{ id: ACCOUNT_A }, { id: ACCOUNT_B }];
  const settings = { lastActiveAccountId: options.lastActiveAccountId ?? '' };
  const savedSettings: Array<[string, string]> = [];
  const savedAccounts: FakeAccount[][] = [];
  const injected: Frame[] = [];
  const failedInjections = new Set<string>();
  const views = new Map<string, FakeView>();
  let activeAccountId = options.activeAccountId ?? ACCOUNT_A;
  let windowDestroyed = options.windowDestroyed ?? false;
  let emailCaptured = 0;

  const chrome = new AccountChrome<FakeAccount>({
    window: () => ({ isDestroyed: () => windowDestroyed }) as unknown as BaseWindow,
    accounts: {
      list: () => accounts,
      save: (list) => {
        savedAccounts.push(list.map((account) => ({ ...account })));
      },
    },
    settings: {
      loadSettings: () => ({ lastActiveAccountId: settings.lastActiveAccountId }),
      saveSetting: (key, value) => {
        savedSettings.push([key, value]);
        settings.lastActiveAccountId = value;
      },
    },
    activeAccountId: () => activeAccountId,
    viewFor: (accountId) => views.get(accountId)?.asView(),
    appName: 'Magimal',
    serviceName: 'Example Mail',
    isDark: () => options.isDark ?? false,
    translate: t,
    signedInUrlPrefix: 'https://mail.example.test/mail/',
    injectSubframeCss: async (frame) => {
      injected.push(frame as unknown as Frame);
      if (failedInjections.has((frame as unknown as Frame).url)) {
        throw new Error('frame navigated away');
      }
    },
    onEmailCaptured: () => {
      emailCaptured += 1;
    },
  });

  return {
    chrome,
    accounts,
    settings,
    savedAccounts,
    savedSettings,
    injected,
    failedInjections,
    views,
    setActiveAccountId: (id: string) => {
      activeAccountId = id;
    },
    destroyWindow: () => {
      windowDestroyed = true;
    },
    emailCaptures: () => emailCaptured,
  };
}

describe('AccountChrome.windowIsGone', () => {
  it('reports the window gone once it is destroyed', () => {
    const { chrome, destroyWindow } = makeChrome();
    expect(chrome.windowIsGone()).toBe(false);
    destroyWindow();
    expect(chrome.windowIsGone()).toBe(true);
  });
});

describe('AccountChrome.resolveInitialAccountId', () => {
  it('prefers the account a cold-launch link names', () => {
    const { chrome, settings } = makeChrome({ lastActiveAccountId: ACCOUNT_B });
    expect(chrome.resolveInitialAccountId(ACCOUNT_A)).toEqual({
      id: ACCOUNT_A,
      source: 'launch link',
    });
    expect(settings.lastActiveAccountId).toBe(ACCOUNT_B);
  });

  it('restores the last active account when there is no link', () => {
    const { chrome } = makeChrome({ lastActiveAccountId: ACCOUNT_B });
    expect(chrome.resolveInitialAccountId()).toEqual({
      id: ACCOUNT_B,
      source: 'last active',
    });
  });

  it('clears a remembered account that is no longer configured', () => {
    const { chrome, settings, savedSettings } = makeChrome({
      lastActiveAccountId: 'account_removed',
    });
    expect(chrome.resolveInitialAccountId()).toEqual({
      id: ACCOUNT_A,
      source: 'first account',
    });
    expect(settings.lastActiveAccountId).toBe('');
    expect(savedSettings).toEqual([['lastActiveAccountId', '']]);
  });

  it('falls back to the first account for a link that names one not configured', () => {
    const { chrome } = makeChrome();
    expect(chrome.resolveInitialAccountId('nobody@example.test')).toEqual({
      id: ACCOUNT_A,
      source: 'first account',
    });
  });
});

describe('AccountChrome offline surface', () => {
  it('replaces a failed load with the offline page naming the failed URL', () => {
    const { chrome } = makeChrome({ isDark: true });
    const view = new FakeView();
    chrome.handleLoadFailure(ACCOUNT_A, view.asView(), 'https://mail.example.test/mail/u/0/');
    expect(view.urls).toHaveLength(1);
    const page = decodeURIComponent(view.urls[0]);
    expect(view.urls[0].startsWith('data:text/html')).toBe(true);
    expect(page).toContain('Magimal');
    expect(page).toContain('Example Mail');
    expect(page).toContain('https://mail.example.test/mail/u/0/');
  });

  it('reloads the failed URL of the active account when the network returns', () => {
    const ctx = makeChrome();
    const view = new FakeView();
    ctx.views.set(ACCOUNT_A, view);
    ctx.chrome.handleLoadFailure(ACCOUNT_A, view.asView(), 'https://mail.example.test/mail/a');
    view.urls = [];

    ctx.chrome.handleNetworkStatusChange(false);
    expect(view.urls).toHaveLength(0);

    ctx.chrome.handleNetworkStatusChange(true);
    expect(view.urls).toEqual(['https://mail.example.test/mail/a']);

    // The remembered URL is spent, so a second reconnect does not reload again.
    ctx.chrome.handleNetworkStatusChange(true);
    expect(view.urls).toHaveLength(1);
  });

  it('leaves another account’s failed URL alone', () => {
    const ctx = makeChrome({ activeAccountId: ACCOUNT_A });
    const viewA = new FakeView();
    const viewB = new FakeView();
    ctx.views.set(ACCOUNT_A, viewA);
    ctx.views.set(ACCOUNT_B, viewB);
    ctx.chrome.handleLoadFailure(ACCOUNT_B, viewB.asView(), 'https://mail.example.test/mail/b');
    viewB.urls = [];

    ctx.chrome.handleNetworkStatusChange(true);
    expect(viewB.urls).toHaveLength(0);

    ctx.setActiveAccountId(ACCOUNT_B);
    ctx.chrome.handleNetworkStatusChange(true);
    expect(viewB.urls).toEqual(['https://mail.example.test/mail/b']);
  });

  it('does not reload a suspended account whose view has gone', () => {
    const ctx = makeChrome();
    const view = new FakeView();
    ctx.views.set(ACCOUNT_A, view);
    ctx.chrome.handleLoadFailure(ACCOUNT_A, view.asView(), 'https://mail.example.test/mail/a');
    view.urls = [];
    view.closed = true;

    ctx.chrome.handleNetworkStatusChange(true);
    expect(view.urls).toHaveLength(0);
  });

  it('forgets a failed URL once the page has navigated somewhere that loaded', () => {
    const ctx = makeChrome();
    const view = new FakeView();
    ctx.views.set(ACCOUNT_A, view);
    ctx.chrome.handleLoadFailure(ACCOUNT_A, view.asView(), 'https://mail.example.test/mail/a');
    view.urls = [];

    ctx.chrome.clearFailedUrl(ACCOUNT_A, 'https://mail.example.test/mail/b');
    ctx.chrome.handleNetworkStatusChange(true);
    expect(view.urls).toHaveLength(0);
  });

  it('keeps the failed URL when the offline page itself navigates', () => {
    const ctx = makeChrome();
    const view = new FakeView();
    ctx.views.set(ACCOUNT_A, view);
    ctx.chrome.handleLoadFailure(ACCOUNT_A, view.asView(), 'https://mail.example.test/mail/a');
    view.urls = [];

    ctx.chrome.clearFailedUrl(ACCOUNT_A, 'data:text/html;charset=utf-8,offline');
    ctx.chrome.handleNetworkStatusChange(true);
    expect(view.urls).toEqual(['https://mail.example.test/mail/a']);
  });

  it('drops the failed URL and the email mark when an account is removed', async () => {
    const ctx = makeChrome();
    const view = new FakeView();
    view.url = 'https://mail.example.test/mail/u/0/';
    view.executeResult = 'someone@example.test';
    const contents = view.webContents as unknown as WebContents;
    ctx.views.set(ACCOUNT_A, view);
    ctx.chrome.captureAccountEmail(ACCOUNT_A, contents);
    await vi.waitFor(() => expect(ctx.accounts[0].email).toBe('someone@example.test'));
    ctx.accounts[0].email = undefined;
    ctx.chrome.handleLoadFailure(ACCOUNT_A, view.asView(), 'https://mail.example.test/mail/a');
    view.urls = [];

    ctx.chrome.forgetAccount(ACCOUNT_A);
    ctx.chrome.handleNetworkStatusChange(true);
    expect(view.urls).toHaveLength(0);

    // The account is asked for its address again after removal.
    ctx.chrome.captureAccountEmail(ACCOUNT_A, contents);
    await vi.waitFor(() => expect(ctx.accounts[0].email).toBe('someone@example.test'));
    expect(view.webContents.executeJavaScript).toHaveBeenCalledTimes(2);
  });
});

describe('AccountChrome.injectAllSubframes', () => {
  it('walks every nested subframe and skips a destroyed frame', () => {
    const ctx = makeChrome();
    const view = new FakeView();
    const root = makeFrame('https://mail.example.test/mail/');
    const childA = makeFrame('https://mail.example.test/panel/a');
    const childB = makeFrame('https://mail.example.test/panel/b');
    const grandchild = makeFrame('https://mail.example.test/panel/a/inner');
    const dead = makeFrame('https://mail.example.test/panel/dead');
    const orphan = makeFrame('https://mail.example.test/panel/dead/inner');
    childA.frames.push(grandchild);
    dead.destroyed = true;
    dead.frames.push(orphan);
    root.frames.push(childA, childB, dead);
    view.webContents.mainFrame = root as unknown as WebFrameMain;

    ctx.chrome.injectAllSubframes(view.asView());

    expect(ctx.injected.map((frame) => frame.url)).toEqual([
      childA.url,
      grandchild.url,
      childB.url,
    ]);
  });

  it('keeps walking after one frame’s injection rejects', async () => {
    const ctx = makeChrome();
    const view = new FakeView();
    const root = makeFrame('https://mail.example.test/mail/');
    const childA = makeFrame('https://mail.example.test/panel/a');
    const childB = makeFrame('https://mail.example.test/panel/b');
    root.frames.push(childA, childB);
    view.webContents.mainFrame = root as unknown as WebFrameMain;
    ctx.failedInjections.add(childA.url);

    ctx.chrome.injectAllSubframes(view.asView());
    // Let the rejected injection settle; an unhandled rejection fails the test run.
    await Promise.resolve();
    await Promise.resolve();

    expect(ctx.injected.map((frame) => frame.url)).toEqual([childA.url, childB.url]);
  });
});

describe('AccountChrome.captureAccountEmail', () => {
  it('records the address once and saves it', async () => {
    const ctx = makeChrome();
    const view = new FakeView();
    view.url = 'https://mail.example.test/mail/u/0/';
    view.executeResult = 'someone@example.test';

    ctx.chrome.captureAccountEmail(ACCOUNT_A, view.webContents as unknown as WebContents);
    await vi.waitFor(() => expect(ctx.accounts[0].email).toBe('someone@example.test'));

    expect(ctx.savedAccounts).toHaveLength(1);
    expect(ctx.savedAccounts[0][0].email).toBe('someone@example.test');
    expect(ctx.emailCaptures()).toBe(1);

    // A second settle on the same page does not ask again.
    ctx.chrome.captureAccountEmail(ACCOUNT_A, view.webContents as unknown as WebContents);
    await Promise.resolve();
    expect(view.webContents.executeJavaScript).toHaveBeenCalledTimes(1);
    expect(ctx.emailCaptures()).toBe(1);
  });

  it('does not ask a page that is not the app’s signed-in surface', async () => {
    const ctx = makeChrome();
    const view = new FakeView();
    view.url = 'https://accounts.google.com/signin';
    view.executeResult = 'someone@example.test';

    ctx.chrome.captureAccountEmail(ACCOUNT_A, view.webContents as unknown as WebContents);
    await Promise.resolve();

    expect(view.webContents.executeJavaScript).not.toHaveBeenCalled();
    expect(ctx.accounts[0].email).toBeUndefined();
  });

  it('does not ask for an account that already has an address', async () => {
    const ctx = makeChrome({ accounts: [{ id: ACCOUNT_A, email: 'known@example.test' }] });
    const view = new FakeView();
    view.url = 'https://mail.example.test/mail/u/0/';
    view.executeResult = 'other@example.test';

    ctx.chrome.captureAccountEmail(ACCOUNT_A, view.webContents as unknown as WebContents);
    await Promise.resolve();

    expect(view.webContents.executeJavaScript).not.toHaveBeenCalled();
  });

  it('asks again on the next load when the page showed no address', async () => {
    vi.useFakeTimers();
    try {
      const ctx = makeChrome();
      const view = new FakeView();
      view.url = 'https://mail.example.test/mail/u/0/';
      view.executeResult = '';
      const contents = view.webContents as unknown as WebContents;

      ctx.chrome.captureAccountEmail(ACCOUNT_A, contents);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(view.webContents.executeJavaScript.mock.calls.length).toBeGreaterThan(1);
      expect(ctx.accounts[0].email).toBeUndefined();

      view.executeResult = 'someone@example.test';
      ctx.chrome.captureAccountEmail(ACCOUNT_A, contents);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(ctx.accounts[0].email).toBe('someone@example.test');
    } finally {
      vi.useRealTimers();
    }
  });
});
