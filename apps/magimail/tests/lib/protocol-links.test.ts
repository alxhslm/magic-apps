import type { AccountId } from '@magic-apps/core';
import { describe, it, expect, vi } from 'vitest';
import type { BaseWindow } from 'electron';

const { warnSpy } = vi.hoisted(() => ({ warnSpy: vi.fn() }));

vi.mock('../../src/main/windows/compose.js', () => ({
  openDetachedThreadWindow: vi.fn(),
  openDetachedComposeWindow: vi.fn(),
  closeAllComposeWindows: vi.fn(),
}));

vi.mock('@magic-apps/core/logger', async () => {
  const { makeLoggerStub } = await import('../native-stubs.js');
  return makeLoggerStub({ logger: { warn: warnSpy } });
});

vi.mock('electron', async () => {
  const { makeElectronStub } = await import('../native-stubs.js');
  const electron = makeElectronStub();
  electron.app.name = 'Magimail';
  vi.mocked(electron.app.getPath).mockReturnValue('/tmp');
  vi.mocked(electron.app.getVersion).mockReturnValue('1.0.0');
  // A promise that never settles: the suite drives `whenReady` itself.
  vi.mocked(electron.app.whenReady).mockReturnValue(new Promise(() => {}));
  return electron;
});

import {
  accountIdFromLink,
  composeLinkHasFields,
  composePopoutPlan,
  incomingLink,
  initialThreadFromLink,
  isAllowedGmailNavigationUrl,
  isIncomingLinkArg,
  parsePopout,
} from '../../src/lib/protocol-links.js';
import { dispatchProtocolUrl, MAILBOX_ROUTES, servedLinkRoute } from '../../src/main.js';
import type { AccountsManager } from '../../src/main/windows/accounts-manager.js';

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

    await dispatchProtocolUrl(
      'magimail://snoozed',
      mockAccountsManager as unknown as AccountsManager,
    );

    expect(mockAccountsManager.openInAccount).toHaveBeenCalledWith(
      undefined,
      'https://mail.google.com/mail/u/0/#snoozed',
    );
  });

  it('preserves account parameter when routing snoozed mailbox', async () => {
    const mockAccountsManager = {
      openInAccount: vi.fn(),
    };

    await dispatchProtocolUrl(
      'magimail://snoozed?account=work',
      mockAccountsManager as unknown as AccountsManager,
    );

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
      getAccounts: () => [{ id: 'work' as AccountId, partition: 'persist:work' }],
      getActiveAccountId: () => 'work',
      performThreadAction: vi.fn(),
      openThreadPopout: vi.fn().mockResolvedValue(true),
    };

    await dispatchProtocolUrl(
      'magimail://thread/1a1450dda5e47153?account=work&popout=1',
      mockAccountsManager as unknown as AccountsManager,
      null,
    );

    expect(mockAccountsManager.openThreadPopout).toHaveBeenCalledWith('work', '1a1450dda5e47153');
    expect(mockAccountsManager.performThreadAction).not.toHaveBeenCalled();
  });

  it('says which thread failed to open, rather than dropping the link in silence', async () => {
    const mockAccountsManager = {
      getAccounts: () => [{ id: 'work' as AccountId, partition: 'persist:work' }],
      getActiveAccountId: () => 'work',
      performThreadAction: vi.fn().mockResolvedValue(false),
    };
    warnSpy.mockClear();

    await dispatchProtocolUrl(
      'magimail://thread/1a1450dda5e47153?account=work',
      mockAccountsManager as unknown as AccountsManager,
      null,
    );

    // The open drops in silence when a dialog is up or Gmail is not showing, so this line is
    // the only evidence the link was seen at all.
    await vi.waitFor(() =>
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('1a1450dda5e47153')),
    );
    expect(mockAccountsManager.performThreadAction).toHaveBeenCalledWith(
      'work',
      '1a1450dda5e47153',
      'open',
    );
  });

  it('drops a link naming a route this build does not serve, before raising anything', async () => {
    const mockAccountsManager = {
      getAccounts: () => [{ id: 'work' as AccountId, partition: 'persist:work' }],
      getActiveAccountId: () => 'work',
      openInAccount: vi.fn(),
    };
    warnSpy.mockClear();

    await dispatchProtocolUrl(
      'magimail://settings?account=work',
      mockAccountsManager as unknown as AccountsManager,
      null,
    );

    // The route is logged rather than passed through, and nothing opened: the complaint in
    // #239 is an app that came forward and then did nothing.
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('settings'));
    expect(mockAccountsManager.openInAccount).not.toHaveBeenCalled();
  });

  it('shows a dialog for a thread that named something and did not open', async () => {
    const { dialog } = await import('electron');
    vi.mocked(dialog.showMessageBox).mockClear();
    warnSpy.mockClear();
    const mockAccountsManager = {
      getAccounts: () => [{ id: 'work' as AccountId, partition: 'persist:work' }],
      getActiveAccountId: () => 'work',
      performThreadAction: vi.fn().mockResolvedValue(false),
    };

    await dispatchProtocolUrl(
      'magimail://thread/1a1450dda5e47153?account=work',
      mockAccountsManager as unknown as AccountsManager,
      null,
    );

    // Logged as well as shown: the dialog is for the user, the line is for the bug report.
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('1a1450dda5e47153'));
    await vi.waitFor(() => expect(dialog.showMessageBox).toHaveBeenCalled());
    const [options] = vi.mocked(dialog.showMessageBox).mock.calls[0];
    expect(options).toEqual(
      expect.objectContaining({ type: 'warning', detail: expect.stringContaining('1a1450') }),
    );
  });

  it('logs a link that named no route without showing a dialog', async () => {
    const { dialog } = await import('electron');
    vi.mocked(dialog.showMessageBox).mockClear();
    warnSpy.mockClear();
    const mockAccountsManager = { getAccounts: () => [], getActiveAccountId: () => undefined };

    await dispatchProtocolUrl(
      'magimail://settings',
      mockAccountsManager as unknown as AccountsManager,
      null,
    );

    expect(warnSpy).toHaveBeenCalled();
    // Nothing the user could act on, and any page can launch a custom scheme.
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
  });

  it('drops a thread link that names no thread, before raising anything', async () => {
    const mockAccountsManager = {
      getAccounts: () => [{ id: 'work' as AccountId, partition: 'persist:work' }],
      getActiveAccountId: () => 'work',
      performThreadAction: vi.fn(),
    };
    warnSpy.mockClear();

    // `magimail://thread` and `magimail://thread/` both leave the id empty: there is no thread
    // to name, so nothing is raised and nothing is opened.
    await dispatchProtocolUrl(
      'magimail://thread/?account=work',
      mockAccountsManager as unknown as AccountsManager,
      null,
    );

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('no route'));
    expect(mockAccountsManager.performThreadAction).not.toHaveBeenCalled();
  });

  it('says a triage link failed rather than discarding the outcome', async () => {
    // A triage that cannot land is the one failure the rule never allows to be silent, because
    // the link named a thread and the press asked for something to happen.
    const { dialog } = await import('electron');
    vi.mocked(dialog.showMessageBox).mockClear();
    const mockAccountsManager = {
      getAccounts: () => [{ id: 'work' as AccountId, partition: 'persist:work' }],
      getAccountIdForWebContentsId: () => 'work',
      getMailboxSource: () => ({ triageThread: vi.fn().mockResolvedValue(false) }),
      getActiveAccountId: () => 'work',
    };

    await dispatchProtocolUrl(
      'magimail://thread/1a1450dda5e47153?account=work&action=archive',
      mockAccountsManager as unknown as AccountsManager,
      null,
    );

    await vi.waitFor(() => expect(dialog.showMessageBox).toHaveBeenCalled());
  });

  it('composes in the account view when popout is 0', async () => {
    const mockAccountsManager = {
      switchAccount: vi.fn(),
      triggerComposePopout: vi.fn(),
      triggerMailAction: vi.fn(),
    };

    await dispatchProtocolUrl(
      'magimail://compose?account=work&popout=0',
      mockAccountsManager as unknown as AccountsManager,
      null,
    );

    expect(mockAccountsManager.triggerMailAction).toHaveBeenCalledWith('compose', 'work');
    expect(mockAccountsManager.triggerComposePopout).not.toHaveBeenCalled();
  });

  it('composes in the account view when popout is omitted, and pops out when 1', async () => {
    const mockAccountsManager = {
      switchAccount: vi.fn(),
      triggerComposePopout: vi.fn(),
      triggerMailAction: vi.fn(),
    };

    await dispatchProtocolUrl(
      'magimail://compose?account=work',
      mockAccountsManager as unknown as AccountsManager,
      null,
    );

    expect(mockAccountsManager.triggerMailAction).toHaveBeenCalledWith('compose', 'work');
    expect(mockAccountsManager.triggerComposePopout).not.toHaveBeenCalled();

    await dispatchProtocolUrl(
      'magimail://compose?account=work&popout=1',
      mockAccountsManager as unknown as AccountsManager,
      null,
    );

    expect(mockAccountsManager.triggerComposePopout).toHaveBeenCalledTimes(1);
    expect(mockAccountsManager.triggerComposePopout).toHaveBeenCalledWith(
      expect.any(String),
      'work',
    );
  });

  it('opens the pop-out for a compose link that brings fields, whichever way popout is set', async () => {
    for (const suffix of ['&popout=0', '', '&popout=1']) {
      const mockAccountsManager = {
        switchAccount: vi.fn(),
        triggerComposePopout: vi.fn(),
        triggerMailAction: vi.fn(),
      };

      // `popout=0` asks for the box that cannot hold fields. The draft is what the link is
      // for, so it wins and the flag is ignored rather than the fields being dropped.
      await dispatchProtocolUrl(
        `magimail://compose?account=work&to=alex%40corp.com&su=Hello${suffix}`,
        mockAccountsManager as unknown as AccountsManager,
        null,
      );

      expect(mockAccountsManager.triggerComposePopout).toHaveBeenCalledWith(
        expect.stringContaining('to=alex%40corp.com'),
        'work',
      );
      expect(mockAccountsManager.triggerMailAction).not.toHaveBeenCalled();
    }
  });

  it('does not raise the main window behind a pop-out a field link asked for', async () => {
    const mockAccountsManager = {
      switchAccount: vi.fn(),
      triggerComposePopout: vi.fn(),
      triggerMailAction: vi.fn(),
    };
    const win = { isMinimized: () => true, restore: vi.fn(), show: vi.fn(), focus: vi.fn() };

    // No `popout` param, so the flag alone would say "account view" and raise this window.
    await dispatchProtocolUrl(
      'magimail://compose?account=work&to=alex%40corp.com',
      mockAccountsManager as unknown as AccountsManager,
      win as unknown as BaseWindow,
    );

    expect(win.restore).not.toHaveBeenCalled();
    expect(win.show).not.toHaveBeenCalled();
    expect(win.focus).not.toHaveBeenCalled();
  });

  it('opens the pop-out for a compose link that brings fields and says nothing about popout', async () => {
    const mockAccountsManager = {
      switchAccount: vi.fn(),
      triggerComposePopout: vi.fn(),
      triggerMailAction: vi.fn(),
    };

    await dispatchProtocolUrl(
      'magimail://compose?account=work&su=Hello',
      mockAccountsManager as unknown as AccountsManager,
      null,
    );

    expect(mockAccountsManager.triggerComposePopout).toHaveBeenCalledWith(
      expect.any(String),
      'work',
    );
    expect(mockAccountsManager.triggerMailAction).not.toHaveBeenCalled();
  });

  it('leaves a blank compose in the account view when popout is 0 and when it is omitted', async () => {
    for (const link of [
      'magimail://compose?account=work&popout=0',
      'magimail://compose?account=work',
    ]) {
      const mockAccountsManager = {
        switchAccount: vi.fn(),
        triggerComposePopout: vi.fn(),
        triggerMailAction: vi.fn(),
      };

      await dispatchProtocolUrl(link, mockAccountsManager as unknown as AccountsManager, null);

      expect(mockAccountsManager.triggerMailAction).toHaveBeenCalledWith('compose', 'work');
      expect(mockAccountsManager.triggerComposePopout).not.toHaveBeenCalled();
    }
  });
});

describe('servedLinkRoute', () => {
  it('answers for every route the dispatch serves', () => {
    for (const route of Object.keys(MAILBOX_ROUTES)) {
      expect(servedLinkRoute(`magimail://${route}`)).toBe(route);
    }
    for (const route of ['compose', 'search', 'navigate', 'open']) {
      expect(servedLinkRoute(`magimail://${route}`)).toBe(route);
    }
    // The three that name their target in the path are answered with one, since a bare route
    // of each kind is refused for naming nothing.
    expect(servedLinkRoute('magimail://thread/18fa24b91ac051')).toBe('thread');
    expect(servedLinkRoute('magimail://label/Work')).toBe('label');
    expect(servedLinkRoute('magimail://category/social')).toBe('category');
  });

  it('answers for nothing else, including a bare scheme and another app’s link', () => {
    expect(servedLinkRoute('magimail://settings')).toBeUndefined();
    expect(servedLinkRoute('magimail://')).toBeUndefined();
    // Served as a route, but it names nothing to open, so it is not one for this purpose: the
    // window is raised only for a route that is going to do something.
    expect(servedLinkRoute('magimail://thread')).toBeUndefined();
    expect(servedLinkRoute('magimail://thread/')).toBeUndefined();
    expect(servedLinkRoute('magimail://label/')).toBeUndefined();
    expect(servedLinkRoute('magimail://category/')).toBeUndefined();
    // Nested labels keep their slashes, so only a wholly empty path is refused.
    expect(servedLinkRoute('magimail://label/Work/Projects')).toBe('label');
    expect(servedLinkRoute('mailto:alex@corp.com')).toBeUndefined();
    expect(servedLinkRoute('magical://event?eid=abc')).toBeUndefined();
    expect(servedLinkRoute('not a url')).toBeUndefined();
  });
});

describe('composePopoutPlan', () => {
  it('follows popout for a blank compose, defaulting to the account view', () => {
    expect(composePopoutPlan(new URLSearchParams(''))).toEqual({
      popout: false,
      overrodeAccountView: false,
    });
    expect(composePopoutPlan(new URLSearchParams('popout=0'))).toEqual({
      popout: false,
      overrodeAccountView: false,
    });
    expect(composePopoutPlan(new URLSearchParams('popout=1'))).toEqual({
      popout: true,
      overrodeAccountView: false,
    });
  });

  it('opens the pop-out for fields, and says when that overruled popout=0', () => {
    expect(composePopoutPlan(new URLSearchParams('to=alex%40corp.com'))).toEqual({
      popout: true,
      overrodeAccountView: false,
    });
    expect(composePopoutPlan(new URLSearchParams('to=alex%40corp.com&popout=0'))).toEqual({
      popout: true,
      overrodeAccountView: true,
    });
  });

  it('does not mistake link plumbing for a field', () => {
    expect(composePopoutPlan(new URLSearchParams('account=work&popout=0'))).toEqual({
      popout: false,
      overrodeAccountView: false,
    });
  });
});

describe('composeLinkHasFields', () => {
  it('reads the five fields Gmail compose takes, and nothing else', () => {
    expect(composeLinkHasFields(new URLSearchParams('to=a%40b.com'))).toBe(true);
    expect(composeLinkHasFields(new URLSearchParams('cc=a%40b.com'))).toBe(true);
    expect(composeLinkHasFields(new URLSearchParams('bcc=a%40b.com'))).toBe(true);
    expect(composeLinkHasFields(new URLSearchParams('su=Hello'))).toBe(true);
    expect(composeLinkHasFields(new URLSearchParams('subject=Hello'))).toBe(true);
    expect(composeLinkHasFields(new URLSearchParams('body=Hi'))).toBe(true);
  });

  it('does not mistake link plumbing, or an empty field, for a draft', () => {
    expect(composeLinkHasFields(new URLSearchParams('account=work&popout=0'))).toBe(false);
    expect(composeLinkHasFields(new URLSearchParams('to=&su='))).toBe(false);
    expect(composeLinkHasFields(new URLSearchParams(''))).toBe(false);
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

describe('incomingLink', () => {
  it("reads Gmail's own scheme as the route that opens the same thing", () => {
    expect(
      incomingLink(
        'googlegmail://conversation/?conversationID=thread-f:1876779786492597973%7Cmsg-f:1876779786492597973&account=alex%40corp.com',
      ),
    ).toBe('magimail://thread/thread-f:1876779786492597973?account=alex%40corp.com');
    // The compose pop-out, because only it can be handed fields.
    expect(incomingLink('googlegmail:///co?to=alex%40corp.com&subject=Hello')).toBe(
      'magimail://compose?to=alex%40corp.com&su=Hello&popout=1',
    );
  });

  it('leaves a link on any other scheme alone', () => {
    expect(incomingLink('magimail://inbox')).toBe('magimail://inbox');
    expect(incomingLink('mailto:alex@corp.com')).toBe('mailto:alex@corp.com');
    expect(incomingLink('googlecalendar://event?eid=abc')).toBe('googlecalendar://event?eid=abc');
  });

  it('logs a Gmail link that names no route we serve, and hands it back unchanged', () => {
    warnSpy.mockClear();
    const unknown = 'googlegmail://settings?account=alex%40corp.com';
    expect(incomingLink(unknown)).toBe(unknown);
    expect(warnSpy).toHaveBeenCalledOnce();
    expect(warnSpy.mock.calls[0][0]).toContain('googlegmail');
  });

  it('does not log a magimail link it was never asked to translate', () => {
    warnSpy.mockClear();
    incomingLink('magimail://inbox');
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

describe('isIncomingLinkArg', () => {
  it('answers for both of the schemes the bundle claims, and for mailto:', () => {
    expect(isIncomingLinkArg('magimail://thread/abc')).toBe(true);
    expect(isIncomingLinkArg('googlegmail://conversation/?conversationID=thread-f:1')).toBe(true);
    expect(isIncomingLinkArg('mailto:alex@corp.com')).toBe(true);
  });

  it('leaves the calendar scheme and an ordinary argument alone', () => {
    expect(isIncomingLinkArg('googlecalendar://event?eid=abc')).toBe(false);
    expect(isIncomingLinkArg('--inspect=9229')).toBe(false);
  });
});
