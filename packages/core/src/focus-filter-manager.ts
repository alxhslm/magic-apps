import * as path from 'node:path';

import type { AccountId } from './account.js';
import {
  readFocusFilterFile,
  watchFocusFilterNotification,
  type FocusNotificationSource,
} from './focus-filter-file.js';
import { createLogger } from './logger.js';

export type FocusFilterChangeCallback<T> = (filter: T | null) => void;

export interface FocusFilterManagerOptions<T extends object> {
  /** The distributed notification the app's extension posts after rewriting the file. */
  notificationName: string;
  /** Where the extension may have written the filter, most specific first. */
  paths: () => (string | null)[];
  /** The native addon's Focus callbacks, or null when unavailable. */
  notificationSource: () => FocusNotificationSource | null | undefined;
  /** Turns the file into this app's filter, pruning accounts that no longer exist. */
  parse: (json: Record<string, unknown> | null, liveAccountIds: readonly AccountId[]) => T | null;
  /** Whether two filters would silence the same things, in the same way. */
  same: (a: T | null, b: T | null) => boolean;
  /** Copy so callers cannot mutate the held state. */
  clone: (filter: T) => T;
  /** Normalises a filter passed in, or null when it silences nothing. */
  normalise: (filter: T | null) => T | null;
  /** The line logged whenever the active filter changes. */
  describe: (filter: T | null) => string;
  /** Logger scope; defaults to `FocusFilter`. */
  logScope?: string;
}

export interface FocusFilterManager<T extends object> {
  getActive(): T | null;
  set(filter: T | null): void;
  onChanged(callback: FocusFilterChangeCallback<T>): () => void;
  clearListeners(): void;
  reload(liveAccountIds: readonly AccountId[]): void;
  startWatcher(getLiveAccountIds: () => readonly AccountId[]): void;
}

/** Where the extension may have written the filter, most specific first. */
export function focusFilterCandidatePaths(input: {
  groupContainerPath: string | null;
  userDataPath: string;
}): (string | null)[] {
  return [
    input.groupContainerPath ? path.join(input.groupContainerPath, 'focus-filter.json') : null,
    path.join(input.userDataPath, 'focus-filter.json'),
  ];
}

/**
 * Holds the active Focus filter and keeps it in step with the extension's file.
 *
 * Reading the file, reloading only on a real change and fanning changes to listeners are
 * the same in both apps. The filter's shape and the rule for when it silences something
 * stay with the app.
 */
export function createFocusFilterManager<T extends object>(
  options: FocusFilterManagerOptions<T>,
): FocusFilterManager<T> {
  const log = createLogger(options.logScope ?? 'FocusFilter');
  let currentFilter: T | null = null;
  const listeners = new Set<FocusFilterChangeCallback<T>>();

  const getActive = (): T | null => (currentFilter ? options.clone(currentFilter) : null);

  const set = (filter: T | null): void => {
    const next = options.normalise(filter);
    if (options.same(next, currentFilter)) return;
    currentFilter = next;

    log.info(options.describe(currentFilter));

    for (const listener of listeners) {
      try {
        listener(getActive());
      } catch (err) {
        log.error('Listener error:', err);
      }
    }
  };

  const reload = (liveAccountIds: readonly AccountId[]): void => {
    const next = options.parse(readFocusFilterFile(options.paths()), liveAccountIds);
    if (options.same(next, getActive())) return;
    set(next);
  };

  const startWatcher = (getLiveAccountIds: () => readonly AccountId[]): void => {
    const source = options.notificationSource() ?? {};
    watchFocusFilterNotification(source, options.notificationName, () => {
      reload(getLiveAccountIds());
    });
    reload(getLiveAccountIds());
  };

  return {
    getActive,
    set,
    onChanged: (callback) => {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
    clearListeners: () => listeners.clear(),
    reload,
    startWatcher,
  };
}
