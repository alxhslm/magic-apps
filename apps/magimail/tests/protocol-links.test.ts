import { describe, it, expect, vi } from 'vitest';

vi.mock('../src/compose.js', () => ({
  openDetachedThreadWindow: vi.fn(),
  openDetachedComposeWindow: vi.fn(),
  closeAllComposeWindows: vi.fn(),
}));

vi.mock('electron', () => ({
  app: {
    name: 'Magimail',
    getPath: vi.fn().mockReturnValue('/tmp'),
    setPath: vi.fn(),
    commandLine: { appendSwitch: vi.fn() },
    getVersion: vi.fn().mockReturnValue('1.0.0'),
    isPackaged: false,
    on: vi.fn(),
    whenReady: vi.fn().mockReturnValue(new Promise(() => {})),
    requestSingleInstanceLock: vi.fn().mockReturnValue(true),
  },
  BaseWindow: vi.fn(),
  BrowserWindow: vi.fn(),
  dialog: { showMessageBox: vi.fn() },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  Menu: { buildFromTemplate: vi.fn(), setApplicationMenu: vi.fn() },
  net: {},
  powerMonitor: { on: vi.fn() },
  session: {},
  shell: {},
}));

import {
  accountIdFromLink,
  initialThreadFromLink,
  isAllowedGmailNavigationUrl,
  parsePopout,
  threadPopoutUrl,
} from '../src/protocol-links.js';
import { openDetachedThreadWindow } from '../src/compose.js';
import { dispatchProtocolUrl, MAILBOX_ROUTES } from '../src/main.js';

describe('accountIdFromLink', () => {
  it('reads the account a thread, inbox, search or compose link names', () => {
    expect(accountIdFromLink('magimail://thread/EID?account=work&action=open')).toBe('work');
    expect(accountIdFromLink('magimail://inbox?account=work')).toBe('work');
    expect(accountIdFromLink('magimail://search?q=invoice&account=work')).toBe('work');
    expect(accountIdFromLink('magimail://compose?account=work')).toBe('work');
    expect(
      accountIdFromLink(
        'magimail://navigate?url=https%3A%2F%2Fmail.google.com%2Fmail&account=work',
      ),
    ).toBe('work');
  });

  it('leaves the choice alone for a mailto: or a link with no account', () => {
    expect(accountIdFromLink('mailto:someone@example.com')).toBeUndefined();
    expect(accountIdFromLink('magimail://inbox')).toBeUndefined();
  });

  it('is undefined for anything that is not a magimail link', () => {
    expect(accountIdFromLink('https://mail.google.com/?account=work')).toBeUndefined();
    expect(accountIdFromLink('not a url')).toBeUndefined();
    expect(accountIdFromLink('')).toBeUndefined();
  });
});

describe('isAllowedGmailNavigationUrl', () => {
  it('allows mail.google.com and gmail.com hosts', () => {
    expect(isAllowedGmailNavigationUrl('https://mail.google.com/mail/u/0/#settings/labels')).toBe(
      true,
    );
    expect(isAllowedGmailNavigationUrl('https://gmail.com/mail/u/0/#inbox')).toBe(true);
    expect(isAllowedGmailNavigationUrl('https://www.gmail.com/mail/u/0/#sent')).toBe(true);
    expect(
      isAllowedGmailNavigationUrl(
        'https://mail.google.com/mail?extsrc=cal&plid=ACUX6DNwTK67PHrtKuZt6DrTTz3oL-Ztw6XYr8A',
      ),
    ).toBe(true);
  });

  it('rejects external and non-Gmail URLs, and plaintext http', () => {
    expect(isAllowedGmailNavigationUrl('http://mail.google.com/mail/u/0/#inbox')).toBe(false);
    expect(isAllowedGmailNavigationUrl('https://calendar.google.com/calendar/r')).toBe(false);
    expect(isAllowedGmailNavigationUrl('https://google.com/search?q=gmail')).toBe(false);
    expect(isAllowedGmailNavigationUrl('https://evil.com/mail.google.com')).toBe(false);
    expect(isAllowedGmailNavigationUrl('javascript:alert(1)')).toBe(false);
    expect(isAllowedGmailNavigationUrl('not a url')).toBe(false);
  });
});

describe('dispatchProtocolUrl', () => {
  it('routes incoming magimail://snoozed to https://mail.google.com/mail/u/0/#snoozed in accountsManager.openInAccount', async () => {
    const mockAccountsManager = {
      openInAccount: vi.fn(),
    };

    await dispatchProtocolUrl('magimail://snoozed', mockAccountsManager);

    expect(mockAccountsManager.openInAccount).toHaveBeenCalledWith(
      undefined,
      'https://mail.google.com/mail/u/0/#snoozed',
    );
  });

  it('preserves account parameter when routing snoozed mailbox', async () => {
    const mockAccountsManager = {
      openInAccount: vi.fn(),
    };

    await dispatchProtocolUrl('magimail://snoozed?account=work', mockAccountsManager);

    expect(mockAccountsManager.openInAccount).toHaveBeenCalledWith(
      'work',
      'https://mail.google.com/mail/u/0/#snoozed',
    );
  });

  it('includes snoozed in MAILBOX_ROUTES', () => {
    expect(MAILBOX_ROUTES.snoozed).toBe('#snoozed');
  });

  it('opens a popped-out thread in its own window without moving the account view', async () => {
    const mockAccountsManager = {
      getAccounts: () => [{ id: 'work', partition: 'persist:work' }],
      getActiveAccountId: () => 'work',
      performThreadAction: vi.fn(),
    };

    await dispatchProtocolUrl(
      'magimail://thread/1a1450dda5e47153?account=work&popout=1',
      mockAccountsManager,
      null,
    );

    expect(openDetachedThreadWindow).toHaveBeenCalledWith(
      expect.any(String),
      'persist:work',
      'https://mail.google.com/mail/u/0/popout?search=inbox&th=%23thread-f%3A1879215857421545811&cvid=1',
      undefined,
    );
    expect(mockAccountsManager.performThreadAction).not.toHaveBeenCalled();
  });

  it('composes in the account view when popout is 0', async () => {
    const mockAccountsManager = {
      switchAccount: vi.fn(),
      triggerComposePopout: vi.fn(),
      triggerMailAction: vi.fn(),
    };

    await dispatchProtocolUrl(
      'magimail://compose?account=work&popout=0',
      mockAccountsManager,
      null,
    );

    expect(mockAccountsManager.triggerMailAction).toHaveBeenCalledWith('compose', 'work');
    expect(mockAccountsManager.triggerComposePopout).not.toHaveBeenCalled();
  });

  it('keeps the compose pop-out when popout is omitted or 1', async () => {
    const mockAccountsManager = {
      switchAccount: vi.fn(),
      triggerComposePopout: vi.fn(),
      triggerMailAction: vi.fn(),
    };

    await dispatchProtocolUrl('magimail://compose?account=work', mockAccountsManager, null);
    await dispatchProtocolUrl(
      'magimail://compose?account=work&popout=1',
      mockAccountsManager,
      null,
    );

    expect(mockAccountsManager.triggerComposePopout).toHaveBeenCalledTimes(2);
    expect(mockAccountsManager.triggerMailAction).not.toHaveBeenCalled();
  });
});

describe('threadPopoutUrl', () => {
  it('builds Gmail’s conversation popout from a legacy thread id', () => {
    expect(threadPopoutUrl('1a1450dda5e47153')).toBe(
      'https://mail.google.com/mail/u/0/popout?search=inbox&th=%23thread-f%3A1879215857421545811&cvid=1',
    );
  });

  it('keeps the hash route when the id has no thread-f ref to build', () => {
    expect(threadPopoutUrl('FMfcgzGxTPQfQcJl')).toBe(
      'https://mail.google.com/mail/u/0/#inbox/FMfcgzGxTPQfQcJl',
    );
  });
});

describe('parsePopout', () => {
  it('reads 1 and 0, and leaves an omitted value to the route', () => {
    expect(parsePopout('1', false)).toEqual({ value: true, recognised: true });
    expect(parsePopout('0', true)).toEqual({ value: false, recognised: true });
    expect(parsePopout(null, true)).toEqual({ value: true, recognised: true });
  });

  it('falls back and reports anything else', () => {
    expect(parsePopout('yes', false)).toEqual({ value: false, recognised: false });
    expect(parsePopout('', true)).toEqual({ value: true, recognised: false });
  });
});

describe('initialThreadFromLink', () => {
  it('extracts threadId and target Gmail URL for thread open links', () => {
    expect(initialThreadFromLink('magimail://thread/1a227a8772aca690?account=work')).toEqual({
      threadId: '1a227a8772aca690',
      url: 'https://mail.google.com/mail/u/0/#inbox/1a227a8772aca690',
    });
    expect(
      initialThreadFromLink('magimail://thread/1a227a8772aca690?account=work&action=open'),
    ).toEqual({
      threadId: '1a227a8772aca690',
      url: 'https://mail.google.com/mail/u/0/#inbox/1a227a8772aca690',
    });
  });

  it('ignores triage actions and non-thread links', () => {
    expect(
      initialThreadFromLink('magimail://thread/1a227a8772aca690?account=work&action=archive'),
    ).toBeUndefined();
    expect(initialThreadFromLink('magimail://inbox?account=work')).toBeUndefined();
    expect(initialThreadFromLink('mailto:someone@example.com')).toBeUndefined();
  });

  it('does not load a popped-out thread into the account view', () => {
    expect(
      initialThreadFromLink('magimail://thread/1a227a8772aca690?account=work&popout=1'),
    ).toBeUndefined();
    expect(
      initialThreadFromLink('magimail://thread/1a227a8772aca690?account=work&popout=0'),
    ).toEqual({
      threadId: '1a227a8772aca690',
      url: 'https://mail.google.com/mail/u/0/#inbox/1a227a8772aca690',
    });
  });
});
