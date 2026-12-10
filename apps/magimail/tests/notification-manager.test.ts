import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  dispatchNotifications,
  setNotificationClickHandler,
  setNotificationActionHandler,
  setNotificationSettingsStore,
} from '../src/notification-manager.js';
import { postNotification } from '@magic-apps/core/notifications';
import { setFocusFilter } from '../src/focus-filter-manager.js';
import { extractVerificationCode } from '../src/verification-code.js';
import { clipboard } from 'electron';
import { type AtomMessage } from '../src/atom-poller.js';

vi.mock('electron', async () => {
  const { makeElectronStub } = await import('./native-stubs.js');
  const electron = makeElectronStub();
  return electron;
});

vi.mock('@magic-apps/core/notifications', () => ({
  postNotification: vi.fn(),
}));

vi.mock('../src/verification-code.js', () => ({
  extractVerificationCode: vi.fn(),
}));

// The manager reads settings through an injected store, so a fake is supplied per test
// rather than stubbing the module. `settings` is reassigned to override single keys.
let settings = {
  menuBarVerificationCodes: false,
  notifications: {
    primary: 'loud',
    updates: 'silent',
    promotions: 'badge',
    social: 'off',
    forums: 'off',
  },
};
setNotificationSettingsStore({ loadSettings: () => settings });

function message(id: string, overrides: Partial<AtomMessage> = {}): AtomMessage {
  return {
    id,
    threadId: `thread_${id}`,
    title: 'Subject',
    summary: 'Snippet',
    link: 'https://mail.google.com',
    modified: '2026-09-06T12:00:00Z',
    issued: '2026-09-06T12:00:00Z',
    from: 'Test <test@example.com>',
    fromEmail: 'test@example.com',
    subject: 'Subject',
    snippet: 'Snippet',
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  setFocusFilter(null);
  settings = {
    menuBarVerificationCodes: false,
    notifications: {
      primary: 'loud',
      updates: 'silent',
      promotions: 'badge',
      social: 'off',
      forums: 'off',
    },
  };
  vi.mocked(extractVerificationCode).mockReturnValue(null);
});

describe('dispatchNotifications', () => {
  it('posts a banner with the Gmail category and its actions', () => {
    dispatchNotifications('account_work', [message('msg_a')]);

    expect(postNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'magimail.msg_a',
        title: 'Test',
        subtitle: 'Subject',
        body: 'Snippet',
        groupId: 'magimail.category.primary',
        silent: false,
        actions: [
          { text: 'Archive', kind: 'archive' },
          { text: 'Mark Read', kind: 'markRead' },
          { text: 'Delete', kind: 'trash' },
        ],
      }),
    );
  });

  it('silences a category set to silent', () => {
    dispatchNotifications('account_work', [message('msg_b', { category: 'updates' })]);

    expect(postNotification).toHaveBeenCalledWith(expect.objectContaining({ silent: true }));
  });

  it('holds back badge-only and off categories', () => {
    dispatchNotifications('account_work', [
      message('msg_c', { category: 'promotions' }),
      message('msg_d', { category: 'social' }),
    ]);

    expect(postNotification).not.toHaveBeenCalled();
  });

  it('drops every banner for an account the Focus silences', () => {
    setFocusFilter({ activeAccountIds: ['account_work'], disableExcludedAccounts: false });

    dispatchNotifications('account_personal', [message('msg_e')]);

    expect(postNotification).not.toHaveBeenCalled();
  });

  it('adds Copy Code when the message carries a verification code', () => {
    vi.mocked(extractVerificationCode).mockReturnValue({ code: '123456' } as never);
    settings = { ...settings, menuBarVerificationCodes: true };

    dispatchNotifications('account_work', [message('msg_f')]);

    expect(postNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        actions: [
          { text: 'Copy Code', kind: 'copyCode' },
          { text: 'Mark Read', kind: 'markRead' },
          { text: 'Archive', kind: 'archive' },
        ],
      }),
    );
  });

  it('does not post the same message twice', () => {
    dispatchNotifications('account_work', [message('msg_g')]);
    dispatchNotifications('account_work', [message('msg_g')]);

    expect(postNotification).toHaveBeenCalledTimes(1);
  });
});

describe('banner presses', () => {
  it('reports a click as an open', () => {
    const onClick = vi.fn();
    setNotificationClickHandler(onClick);
    dispatchNotifications('account_work', [message('msg_h')]);

    const options = vi.mocked(postNotification).mock.calls[0][0];
    options.onClick?.();

    expect(onClick).toHaveBeenCalledWith({
      accountId: 'account_work',
      messageId: 'thread_msg_h',
      action: 'open',
    });
  });

  it('copies a verification code and reports the action', () => {
    const onAction = vi.fn();
    setNotificationActionHandler(onAction);
    vi.mocked(extractVerificationCode).mockReturnValue({ code: '123456' } as never);
    settings = { ...settings, menuBarVerificationCodes: true };
    dispatchNotifications('account_work', [message('msg_i')]);

    const options = vi.mocked(postNotification).mock.calls[0][0];
    options.onAction?.('copyCode');

    expect(clipboard.writeText).toHaveBeenCalledWith('123456');
    expect(onAction).toHaveBeenCalledWith({
      accountId: 'account_work',
      messageId: 'thread_msg_i',
      action: 'copyCode',
      code: '123456',
    });
  });
});
