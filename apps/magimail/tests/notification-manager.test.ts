import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  dispatchNotifications,
  setNotificationClickHandler,
  setNotificationActionHandler,
  handleNotificationEvent,
  prepareNotifications,
} from '../src/notification-manager.js';
import { postNotification } from '@magic-apps/core/notifications';
import { sendToHelper } from '../src/swift-helper.js';
import {
  getNotificationAuthorizationStatus,
  requestNotificationAuthorization,
} from '../src/native-addon.js';
import { setFocusFilter } from '../src/focus-filter-manager.js';
import { loadSettings } from '../src/settings-store.js';
import { extractVerificationCode } from '../src/verification-code.js';
import { clipboard } from 'electron';
import { type AtomMessage } from '../src/atom-poller.js';

vi.mock('electron', () => ({ clipboard: { writeText: vi.fn() } }));

vi.mock('@magic-apps/core/notifications', () => ({
  postNotification: vi.fn(),
}));

vi.mock('../src/swift-helper.js', () => ({
  sendToHelper: vi.fn(),
}));

vi.mock('../src/native-addon.js', () => ({
  getNotificationAuthorizationStatus: vi.fn().mockResolvedValue('denied'),
  requestNotificationAuthorization: vi.fn().mockResolvedValue(true),
}));

vi.mock('../src/settings-store.js', () => ({
  loadSettings: vi.fn(),
}));

vi.mock('../src/verification-code.js', () => ({
  extractVerificationCode: vi.fn(),
}));

const settings = {
  menuBarVerificationCodes: false,
  notifications: {
    primary: 'loud',
    updates: 'silent',
    promotions: 'badge',
    social: 'off',
    forums: 'off',
  },
};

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
  vi.mocked(loadSettings).mockReturnValue(settings as never);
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
    vi.mocked(loadSettings).mockReturnValue({
      ...settings,
      menuBarVerificationCodes: true,
    } as never);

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
    vi.mocked(loadSettings).mockReturnValue({
      ...settings,
      menuBarVerificationCodes: true,
    } as never);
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

describe('permission status', () => {
  it('asks for permission at launch', () => {
    prepareNotifications();

    expect(requestNotificationAuthorization).toHaveBeenCalledOnce();
  });

  it('pushes the current status when the helper asks for it', async () => {
    expect(handleNotificationEvent('notify.permission.get', {})).toBe(true);
    await vi.waitFor(() =>
      expect(sendToHelper).toHaveBeenCalledWith('notify.permission', { status: 'denied' }),
    );
  });

  it('leaves other events to their handlers', () => {
    expect(handleNotificationEvent('settings.changed', {})).toBe(false);
    expect(getNotificationAuthorizationStatus).not.toHaveBeenCalled();
  });
});
