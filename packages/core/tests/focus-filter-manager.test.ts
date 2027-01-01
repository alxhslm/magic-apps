import type { AccountId } from '../src/account.js';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { readFile, watch } = vi.hoisted(() => ({
  readFile: vi.fn(),
  watch: vi.fn(),
}));

vi.mock('../src/focus-filter-file.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/focus-filter-file.js')>()),
  readFocusFilterFile: readFile,
  watchFocusFilterNotification: watch,
}));

vi.mock('../src/logger.js', async () => {
  const { makeLoggerStub } = await import('./stubs.js');
  return makeLoggerStub();
});

const { createFocusFilterManager, focusFilterCandidatePaths } =
  await import('../src/focus-filter-manager.js');

interface Filter {
  values: string[];
}

function managerWith(initial: Record<string, unknown> | null = null) {
  readFile.mockReturnValue(initial);
  return createFocusFilterManager<Filter>({
    notificationName: 'com.example.focusFilterChanged',
    paths: () => ['/tmp/group/focus-filter.json'],
    notificationSource: () => ({ focusWatch: vi.fn(), setFocusCallback: vi.fn() }),
    parse: (json, live) => {
      const values = Array.isArray(json?.values) ? (json.values as string[]) : [];
      const kept = values.filter((value) => live.includes(value as AccountId));
      return kept.length > 0 ? { values: kept } : null;
    },
    same: (a, b) =>
      a === b ||
      (!!a &&
        !!b &&
        a.values.length === b.values.length &&
        a.values.every((v, i) => v === b.values[i])),
    clone: (filter) => ({ values: [...filter.values] }),
    normalise: (filter) =>
      filter && filter.values.length > 0 ? { values: [...filter.values] } : null,
    describe: (filter) => (filter ? `${filter.values.length} active` : 'none'),
  });
}

beforeEach(() => {
  readFile.mockReset();
  watch.mockReset();
});

describe('focusFilterCandidatePaths', () => {
  it('prefers the App Group container and keeps the userData copy as fallback', () => {
    expect(
      focusFilterCandidatePaths({
        groupContainerPath: '/tmp/group',
        userDataPath: '/tmp/user-data',
      }),
    ).toEqual(['/tmp/group/focus-filter.json', '/tmp/user-data/focus-filter.json']);
  });

  it('omits the group candidate when there is no container', () => {
    expect(
      focusFilterCandidatePaths({
        groupContainerPath: null,
        userDataPath: '/tmp/user-data',
      }),
    ).toEqual([null, '/tmp/user-data/focus-filter.json']);
  });
});

describe('createFocusFilterManager', () => {
  it('notifies once for repeated reloads of the same file, and again on change', () => {
    const manager = managerWith({ values: ['acc_work'] });
    const seen: (Filter | null)[] = [];
    manager.onChanged((filter) => seen.push(filter));

    manager.reload(['acc_work' as AccountId]);
    manager.reload(['acc_work' as AccountId]);

    readFile.mockReturnValue({ values: ['acc_work', 'acc_side'] });
    manager.reload(['acc_work' as AccountId, 'acc_side' as AccountId]);

    expect(seen).toEqual([{ values: ['acc_work'] }, { values: ['acc_work', 'acc_side'] }]);
  });

  it('returns a copy so callers cannot mutate the held filter', () => {
    const manager = managerWith({ values: ['acc_work'] });
    manager.reload(['acc_work' as AccountId]);

    const first = manager.getActive();
    first?.values.push('acc_extra');

    expect(manager.getActive()).toEqual({ values: ['acc_work'] });
  });

  it('watches before the initial read, then reloads on each notification', () => {
    const order: string[] = [];
    readFile.mockImplementation(() => {
      order.push('read');
      return { values: ['acc_work'] };
    });
    const holder: { notify?: () => void } = {};
    const source = {
      setFocusCallback: (callback: () => void) => {
        holder.notify = callback;
      },
      focusWatch: vi.fn(),
    };
    watch.mockImplementation((target, name, onChange) => {
      order.push('watch');
      target.setFocusCallback?.(onChange);
      target.focusWatch?.(name);
      return true;
    });
    const watched = createFocusFilterManager<Filter>({
      notificationName: 'com.example.focusFilterChanged',
      paths: () => ['/tmp/group/focus-filter.json'],
      notificationSource: () => source,
      parse: (json) => json as Filter | null,
      same: Object.is,
      clone: (filter) => filter,
      normalise: (filter) => filter,
      describe: () => '',
    });

    watched.startWatcher(() => ['acc_work' as AccountId]);
    expect(order).toEqual(['watch', 'read']);
    expect(source.focusWatch).toHaveBeenCalledWith('com.example.focusFilterChanged');

    readFile.mockReturnValue({ values: ['acc_side'] });
    holder.notify?.();
    expect(watched.getActive()).toEqual({ values: ['acc_side'] });
  });

  it('stops notifying after unsubscribe, and keeps notifying if one listener throws', () => {
    const manager = managerWith({ values: ['acc_work'] });
    const seen: string[] = [];
    manager.onChanged(() => {
      throw new Error('listener failed');
    });
    const unsubscribe = manager.onChanged((filter) =>
      seen.push(filter?.values.join(',') ?? 'none'),
    );

    manager.reload(['acc_work' as AccountId]);
    expect(seen).toEqual(['acc_work']);

    unsubscribe();
    readFile.mockReturnValue(null);
    manager.reload(['acc_work' as AccountId]);
    expect(seen).toEqual(['acc_work']);
  });
});
