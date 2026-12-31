import type { AccountId } from '@magic-apps/core';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  MenuBarManager,
  type TrayEventHandlerDeps,
} from '../../../../src/main/owners/menubar/menubar-manager.js';
import type { AccountConfig } from '@magic-apps/core';
import type { VerificationCodeItem } from '../../../../src/main/owners/mailbox/types.js';

import * as nativeAddon from '../../../../src/main/native/native-addon.js';

const mockPushTray = vi.mocked(nativeAddon.pushTray);
const mockPushVerificationCode = vi.mocked(nativeAddon.pushTrayVerificationCode);
const mockShowTray = vi.mocked(nativeAddon.showTray);
const mockHideTray = vi.mocked(nativeAddon.hideTray);

vi.mock('../../../../src/main/native/native-addon.js', async () => {
  const { makeAddonStub } = await import('../../../native-stubs.js');
  return makeAddonStub();
});

const mockLoadSettings = vi.fn().mockReturnValue({ menuBarUnreadDisplay: 'numbers' });
const mockSettings = { loadSettings: mockLoadSettings };

const noDeps: TrayEventHandlerDeps = {
  getMainWindow: () => null,
  getAccountsManager: () => null,
};

const accounts: AccountConfig[] = [
  {
    id: 'work' as AccountId,
    name: 'Work',
    color: '#3b82f6',
    unreadCount: 2,
    partition: 'persist:work',
  },
] as unknown as AccountConfig[];

const sampleCode: VerificationCodeItem = {
  code: '123456',
  service: 'GitHub',
  subject: 'Your verification code',
  from: 'support@github.com',
  messageId: 'msg-1',
  threadId: 'th-1',
  accountId: 'work' as AccountId,
  receivedAt: 1700000000000,
};

describe('Tray update and verification code deduplication', () => {
  let manager: MenuBarManager;

  beforeEach(() => {
    vi.clearAllMocks();
    mockLoadSettings.mockReturnValue({ menuBarUnreadDisplay: 'numbers' });
    mockShowTray.mockReturnValue(true);
    manager = new MenuBarManager(mockSettings, noDeps);
  });

  describe('tray update deduplication', () => {
    it('skips pushing when the payload has not changed', () => {
      manager.createTray();
      manager.updateTrayData(accounts, 2);
      expect(mockPushTray).toHaveBeenCalledTimes(1);

      manager.updateTrayData(accounts, 2);
      expect(mockPushTray).toHaveBeenCalledTimes(1);
    });

    it('pushes when totalUnread changes', () => {
      manager.createTray();
      manager.updateTrayData(accounts, 2);
      manager.updateTrayData(accounts, 3);

      expect(mockPushTray).toHaveBeenCalledTimes(2);
      expect(mockPushTray.mock.calls[1][0]).toMatchObject({ totalUnread: 3 });
    });

    it('pushes when account data changes', () => {
      manager.createTray();
      manager.updateTrayData(accounts, 2);

      const updatedAccounts: AccountConfig[] = [
        {
          id: 'work' as AccountId,
          name: 'Work',
          color: '#3b82f6',
          unreadCount: 3,
          partition: 'persist:work',
        },
      ] as unknown as AccountConfig[];

      manager.updateTrayData(updatedAccounts, 3);
      expect(mockPushTray).toHaveBeenCalledTimes(2);
      expect(mockPushTray.mock.calls[1][0]).toMatchObject({
        accounts: [expect.objectContaining({ unreadCount: 3 })],
      });
    });

    it('pushes when the unreadDisplay setting changes', () => {
      manager.createTray();
      manager.updateTrayData(accounts, 2);

      mockLoadSettings.mockReturnValue({ menuBarUnreadDisplay: 'dots' });
      manager.updateTrayData(accounts, 2);

      expect(mockPushTray).toHaveBeenCalledTimes(2);
      expect(mockPushTray.mock.calls[1][0]).toMatchObject({ unreadDisplay: 'dots' });
    });

    it('pushes when isOffline or isRestricted changes', () => {
      manager.createTray();
      manager.updateTrayData(accounts, 2, { isOffline: true });
      manager.updateTrayData(accounts, 2, { isOffline: true, isRestricted: true });

      expect(mockPushTray).toHaveBeenCalledTimes(2);
      expect(mockPushTray.mock.calls[0][0]).toMatchObject({
        isOffline: true,
        isRestricted: false,
      });
      expect(mockPushTray.mock.calls[1][0]).toMatchObject({
        isOffline: true,
        isRestricted: true,
      });
    });

    it('forgets the cached payload on destroyTray so a rebuilt item is pushed to', () => {
      manager.createTray();
      manager.updateTrayData(accounts, 2);
      expect(mockPushTray).toHaveBeenCalledTimes(1);

      manager.destroyTray();
      expect(mockHideTray).toHaveBeenCalled();
      vi.clearAllMocks();

      manager.createTray();
      manager.updateTrayData(accounts, 2);
      expect(mockPushTray).toHaveBeenCalledTimes(1);
    });

    it("hands the popover's events to the deps it was built with", () => {
      const sendMessages = vi.fn();
      manager = new MenuBarManager(mockSettings, { ...noDeps, sendMessages });
      manager.createTray();

      const onEvent = mockShowTray.mock.calls.at(-1)?.[0] as (
        method: string,
        params: Record<string, unknown>,
      ) => void;
      onEvent('tray.getMessages', { accountId: 'work' });

      expect(sendMessages).toHaveBeenCalledWith('work');
    });

    it('creates no item when the addon cannot draw one', () => {
      mockShowTray.mockReturnValue(false);
      manager.createTray();
      manager.updateTrayData(accounts, 2);

      expect(mockPushTray).not.toHaveBeenCalled();
    });
  });

  describe('verification code deduplication', () => {
    it('dispatches the empty payload once and skips repeated empties', () => {
      manager.createTray();
      manager.updateVerificationCode(null);
      expect(mockPushVerificationCode).toHaveBeenCalledTimes(1);
      expect(mockPushVerificationCode).toHaveBeenLastCalledWith({});

      manager.updateVerificationCode(null);
      manager.updateVerificationCode(null);
      expect(mockPushVerificationCode).toHaveBeenCalledTimes(1);
    });

    it('dispatches when a code arrives and skips the identical one', () => {
      manager.createTray();
      manager.updateVerificationCode(null);
      manager.updateVerificationCode(sampleCode);

      expect(mockPushVerificationCode).toHaveBeenCalledTimes(2);
      expect(mockPushVerificationCode.mock.calls[1][0]).toMatchObject({
        code: '123456',
        service: 'GitHub',
      });

      manager.updateVerificationCode(sampleCode);
      expect(mockPushVerificationCode).toHaveBeenCalledTimes(2);
    });

    it('dispatches when the code changes or clears', () => {
      manager.createTray();
      manager.updateVerificationCode(sampleCode);
      manager.updateVerificationCode({ ...sampleCode, code: '654321' });

      expect(mockPushVerificationCode).toHaveBeenCalledTimes(2);
      expect(mockPushVerificationCode.mock.calls[1][0]).toMatchObject({ code: '654321' });

      manager.updateVerificationCode(null);
      expect(mockPushVerificationCode).toHaveBeenCalledTimes(3);
      expect(mockPushVerificationCode.mock.calls[2][0]).toEqual({});
    });
  });
});
