import type { AccountId } from '@magic-apps/core';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  createTray,
  updateTrayData,
  updateVerificationCode,
  destroyTray,
} from '../src/menubar-manager.js';
import type { AccountConfig } from '@magic-apps/core';
import type { VerificationCodeItem } from '../src/mailbox/types.js';

import * as nativeAddon from '../src/native-addon.js';

const mockPushTray = vi.mocked(nativeAddon.pushTray);
const mockPushVerificationCode = vi.mocked(nativeAddon.pushTrayVerificationCode);
const mockShowTray = vi.mocked(nativeAddon.showTray);
const mockHideTray = vi.mocked(nativeAddon.hideTray);

vi.mock('../src/native-addon.js', async () => {
  const { makeAddonStub } = await import('./native-stubs.js');
  return makeAddonStub();
});

const mockLoadSettings = vi.fn().mockReturnValue({ menuBarUnreadDisplay: 'numbers' });
const mockSettings = { loadSettings: mockLoadSettings };

const noop = () => {};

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
  beforeEach(() => {
    vi.clearAllMocks();
    mockLoadSettings.mockReturnValue({ menuBarUnreadDisplay: 'numbers' });
    mockShowTray.mockReturnValue(true);
    destroyTray();
    vi.clearAllMocks();
  });

  describe('tray update deduplication', () => {
    it('skips pushing when the payload has not changed', () => {
      createTray(noop, mockSettings);
      updateTrayData(accounts, 2);
      expect(mockPushTray).toHaveBeenCalledTimes(1);

      updateTrayData(accounts, 2);
      expect(mockPushTray).toHaveBeenCalledTimes(1);
    });

    it('pushes when totalUnread changes', () => {
      createTray(noop, mockSettings);
      updateTrayData(accounts, 2);
      updateTrayData(accounts, 3);

      expect(mockPushTray).toHaveBeenCalledTimes(2);
      expect(mockPushTray.mock.calls[1][0]).toMatchObject({ totalUnread: 3 });
    });

    it('pushes when account data changes', () => {
      createTray(noop, mockSettings);
      updateTrayData(accounts, 2);

      const updatedAccounts: AccountConfig[] = [
        {
          id: 'work' as AccountId,
          name: 'Work',
          color: '#3b82f6',
          unreadCount: 3,
          partition: 'persist:work',
        },
      ] as unknown as AccountConfig[];

      updateTrayData(updatedAccounts, 3);
      expect(mockPushTray).toHaveBeenCalledTimes(2);
      expect(mockPushTray.mock.calls[1][0]).toMatchObject({
        accounts: [expect.objectContaining({ unreadCount: 3 })],
      });
    });

    it('pushes when the unreadDisplay setting changes', () => {
      createTray(noop, mockSettings);
      updateTrayData(accounts, 2);

      mockLoadSettings.mockReturnValue({ menuBarUnreadDisplay: 'dots' });
      updateTrayData(accounts, 2);

      expect(mockPushTray).toHaveBeenCalledTimes(2);
      expect(mockPushTray.mock.calls[1][0]).toMatchObject({ unreadDisplay: 'dots' });
    });

    it('pushes when isOffline or isRestricted changes', () => {
      createTray(noop, mockSettings);
      updateTrayData(accounts, 2, { isOffline: true });
      updateTrayData(accounts, 2, { isOffline: true, isRestricted: true });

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
      createTray(noop, mockSettings);
      updateTrayData(accounts, 2);
      expect(mockPushTray).toHaveBeenCalledTimes(1);

      destroyTray();
      expect(mockHideTray).toHaveBeenCalled();
      vi.clearAllMocks();

      createTray(noop, mockSettings);
      updateTrayData(accounts, 2);
      expect(mockPushTray).toHaveBeenCalledTimes(1);
    });

    it("hands the popover's events to the caller as (method, params)", () => {
      const seen: [string, unknown][] = [];
      createTray((method, params) => seen.push([method, params]), mockSettings);

      const onEvent = mockShowTray.mock.calls.at(-1)?.[0] as (
        method: string,
        params: Record<string, unknown>,
      ) => void;
      onEvent('tray.refresh', {});

      expect(seen).toEqual([['tray.refresh', {}]]);
    });

    it('creates no item when the addon cannot draw one', () => {
      mockShowTray.mockReturnValue(false);
      createTray(noop, mockSettings);
      updateTrayData(accounts, 2);

      expect(mockPushTray).not.toHaveBeenCalled();
    });
  });

  describe('verification code deduplication', () => {
    it('dispatches the empty payload once and skips repeated empties', () => {
      createTray(noop, mockSettings);
      updateVerificationCode(null);
      expect(mockPushVerificationCode).toHaveBeenCalledTimes(1);
      expect(mockPushVerificationCode).toHaveBeenLastCalledWith({});

      updateVerificationCode(null);
      updateVerificationCode(null);
      expect(mockPushVerificationCode).toHaveBeenCalledTimes(1);
    });

    it('dispatches when a code arrives and skips the identical one', () => {
      createTray(noop, mockSettings);
      updateVerificationCode(null);
      updateVerificationCode(sampleCode);

      expect(mockPushVerificationCode).toHaveBeenCalledTimes(2);
      expect(mockPushVerificationCode.mock.calls[1][0]).toMatchObject({
        code: '123456',
        service: 'GitHub',
      });

      updateVerificationCode(sampleCode);
      expect(mockPushVerificationCode).toHaveBeenCalledTimes(2);
    });

    it('dispatches when the code changes or clears', () => {
      createTray(noop, mockSettings);
      updateVerificationCode(sampleCode);
      updateVerificationCode({ ...sampleCode, code: '654321' });

      expect(mockPushVerificationCode).toHaveBeenCalledTimes(2);
      expect(mockPushVerificationCode.mock.calls[1][0]).toMatchObject({ code: '654321' });

      updateVerificationCode(null);
      expect(mockPushVerificationCode).toHaveBeenCalledTimes(3);
      expect(mockPushVerificationCode.mock.calls[2][0]).toEqual({});
    });
  });
});
