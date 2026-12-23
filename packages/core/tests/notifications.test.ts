import { describe, it, expect, vi, beforeEach } from 'vitest';

const { FakeNotification, instances, removeAll, remove, isSupported } = vi.hoisted(() => {
  const instances: FakeNotification[] = [];
  const removeAll = vi.fn();
  const remove = vi.fn();
  const isSupported = vi.fn(() => true);

  class FakeNotification {
    static removeAll = removeAll;
    static remove = remove;
    static isSupported = isSupported;

    public readonly options: Record<string, unknown>;
    public shown = false;
    private handlers = new Map<string, (...args: unknown[]) => void>();

    constructor(options: Record<string, unknown>) {
      this.options = options;
      instances.push(this);
    }

    on(event: string, handler: (...args: unknown[]) => void): this {
      this.handlers.set(event, handler);
      return this;
    }

    show(): void {
      this.shown = true;
    }

    emit(event: string, ...args: unknown[]): void {
      this.handlers.get(event)?.(...args);
    }
  }

  return { FakeNotification, instances, removeAll, remove, isSupported };
});

vi.mock('electron', async () => {
  const { makeElectronStub } = await import('./stubs.js');
  return makeElectronStub({ Notification: FakeNotification });
});

import {
  clearAllNotifications,
  postNotification,
  prepareNotifications,
  withdrawNotifications,
} from '../src/notifications.js';

beforeEach(() => {
  instances.length = 0;
  removeAll.mockClear();
  remove.mockClear();
  isSupported.mockClear();
});

describe('prepareNotifications', () => {
  it('triggers the authorization request', () => {
    prepareNotifications();

    expect(isSupported).toHaveBeenCalledOnce();
  });
});

describe('postNotification', () => {
  it('passes the banner content and groups it', () => {
    postNotification({
      id: 'alert-1',
      title: 'Standup',
      subtitle: 'In 5 minutes',
      body: 'Google Meet',
      groupId: 'magical.account.work',
      silent: true,
      icon: '/tmp/category.png',
    });

    expect(instances[0].shown).toBe(true);
    expect(instances[0].options).toMatchObject({
      id: 'alert-1',
      title: 'Standup',
      subtitle: 'In 5 minutes',
      body: 'Google Meet',
      groupId: 'magical.account.work',
      silent: true,
      icon: '/tmp/category.png',
    });
  });

  it('declares the actions in the order the manager reads them back', () => {
    postNotification({
      id: 'alert-1',
      title: 'Standup',
      actions: [
        { text: 'Join Call', kind: 'join' },
        { text: 'Snooze 5m', kind: 'snooze' },
      ],
    });

    expect(instances[0].options.actions).toEqual([
      { type: 'button', text: 'Join Call' },
      { type: 'button', text: 'Snooze 5m' },
    ]);
  });

  it('reports a click and an action by its kind', () => {
    const onClick = vi.fn();
    const onAction = vi.fn();
    postNotification({
      id: 'alert-1',
      title: 'Standup',
      actions: [{ text: 'Snooze 5m', kind: 'snooze' }],
      onClick,
      onAction,
    });

    instances[0].emit('click');
    instances[0].emit('action', { actionIndex: 0 });

    expect(onClick).toHaveBeenCalledOnce();
    expect(onAction).toHaveBeenCalledWith('snooze');
  });

  it('ignores an action index outside the declared set', () => {
    const onAction = vi.fn();
    postNotification({
      id: 'alert-1',
      title: 'Standup',
      actions: [{ text: 'Snooze 5m', kind: 'snooze' }],
      onAction,
    });

    instances[0].emit('action', { actionIndex: 4 });

    expect(onAction).not.toHaveBeenCalled();
  });
});

describe('withdrawNotifications', () => {
  it('removes one delivered banner by its id', () => {
    withdrawNotifications('alert-1');

    expect(remove).toHaveBeenCalledWith(['alert-1']);
  });

  it('removes several banners in one call', () => {
    withdrawNotifications(['alert-1', 'alert-2']);

    expect(remove).toHaveBeenCalledWith(['alert-1', 'alert-2']);
  });

  it('does nothing for an empty list', () => {
    withdrawNotifications([]);

    expect(remove).not.toHaveBeenCalled();
  });
});

describe('clearAllNotifications', () => {
  it('removes every delivered banner', () => {
    clearAllNotifications();

    expect(removeAll).toHaveBeenCalledOnce();
  });
});
