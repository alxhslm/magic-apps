import { describe, it, expect } from 'vitest';
import {
  getNotificationAuthorizationStatus,
  requestNotificationAuthorization,
} from '../src/notification-authorization';

describe('notification authorization', () => {
  it('asks the addon and returns its answer', async () => {
    const load = () => ({
      requestNotificationAuthorization: async () => false,
      notificationAuthorizationStatus: async () => 'denied',
    });

    await expect(requestNotificationAuthorization(load)).resolves.toBe(false);
    await expect(getNotificationAuthorizationStatus(load)).resolves.toBe('denied');
  });

  it('accepts an addon without the methods', async () => {
    const load = () => ({});

    await expect(requestNotificationAuthorization(load)).resolves.toBe(true);
    await expect(getNotificationAuthorizationStatus(load)).resolves.toBe('unknown');
  });

  it('falls back when the addon will not load', async () => {
    const load = () => {
      throw new Error('missing');
    };

    await expect(requestNotificationAuthorization(load)).resolves.toBe(true);
    await expect(getNotificationAuthorizationStatus(load)).resolves.toBe('unknown');
  });
});
