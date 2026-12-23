import type { AccountId } from '@magic-apps/core';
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
import { trackDeliveredBanners } from '../src/delivered-banners.js';

vi.mock('electron', async () => {
  const { makeElectronStub } = await import('./native-stubs.js');
  const electron = makeElectronStub();
  return electron;
});

vi.mock('@magic-apps/core/notifications', () => ({
  postNotification: vi.fn(),
}));

vi.mock('../src/delivered-banners.js', () => ({
  bannerNotificationId: (messageId: string) => `magimail.${messageId}`,
  trackDeliveredBanners: vi.fn(),
}));

vi.mock('../src/verification-code.js', () => ({
  extractVerificationCode: vi.fn(),
}));

// Reassigned per test to override single keys.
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
    subject: 'Subject',
    snippet: 'Snippet',
    link: 'https://mail.google.com',
    modified: '2026-09-06T12:00:00Z',
    issued: '2026-09-06T12:00:00Z',
    from: 'Test <test@example.com>',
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
    dispatchNotifications('account_work' as AccountId, [message('msg_a')]);

    expect(postNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'magimail.msg_a',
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
    dispatchNotifications('account_work' as AccountId, [message('msg_b', { category: 'updates' })]);

    expect(postNotification).toHaveBeenCalledWith(expect.objectContaining({ silent: true }));
  });

  it('holds back badge-only and off categories', () => {
    dispatchNotifications('account_work' as AccountId, [
      message('msg_c', { category: 'promotions' }),
      message('msg_d', { category: 'social' }),
    ]);

    expect(postNotification).not.toHaveBeenCalled();
  });

  it('drops every banner for an account the Focus silences', () => {
    setFocusFilter({
      activeAccountIds: ['account_work' as AccountId],
      disableExcludedAccounts: false,
    });

    dispatchNotifications('account_personal' as AccountId, [message('msg_e')]);

    expect(postNotification).not.toHaveBeenCalled();
  });

  it('adds Copy Code when the message carries a verification code', () => {
    vi.mocked(extractVerificationCode).mockReturnValue({ code: '123456' } as never);
    settings = { ...settings, menuBarVerificationCodes: true };

    dispatchNotifications('account_work' as AccountId, [message('msg_f')]);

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
    dispatchNotifications('account_work' as AccountId, [message('msg_g')]);
    dispatchNotifications('account_work' as AccountId, [message('msg_g')]);

    expect(postNotification).toHaveBeenCalledTimes(1);
    expect(trackDeliveredBanners).toHaveBeenCalledTimes(1);
  });

  it('records every banner it posts so it can be withdrawn later', () => {
    dispatchNotifications('account_work' as AccountId, [message('msg_track')]);

    expect(trackDeliveredBanners).toHaveBeenCalledWith('account_work', [
      expect.objectContaining({ id: 'msg_track', threadId: 'thread_msg_track' }),
    ]);
  });

  it('records each banner as it posts, so a later throw cannot orphan an earlier one', () => {
    vi.mocked(postNotification)
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => {
        throw new Error('post failed');
      });

    expect(() =>
      dispatchNotifications('account_work' as AccountId, [
        message('msg_partial_1'),
        message('msg_partial_2'),
      ]),
    ).toThrow('post failed');

    expect(trackDeliveredBanners).toHaveBeenCalledTimes(1);
    expect(trackDeliveredBanners).toHaveBeenCalledWith('account_work', [
      expect.objectContaining({ id: 'msg_partial_1' }),
    ]);
  });

  it('does not record a banner a category level or a muted Focus held back', () => {
    dispatchNotifications('account_work' as AccountId, [
      message('msg_held', { category: 'promotions' }),
      message('msg_off', { category: 'social' }),
    ]);
    setFocusFilter({
      activeAccountIds: ['account_work' as AccountId],
      disableExcludedAccounts: false,
    });
    dispatchNotifications('account_personal' as AccountId, [message('msg_muted')]);

    expect(trackDeliveredBanners).not.toHaveBeenCalled();
  });
});

describe('banner presses', () => {
  it('reports a click as an open', () => {
    const onClick = vi.fn();
    setNotificationClickHandler(onClick);
    dispatchNotifications('account_work' as AccountId, [message('msg_h')]);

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
    dispatchNotifications('account_work' as AccountId, [message('msg_i')]);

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
