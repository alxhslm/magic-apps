import * as fs from 'node:fs';

import { parseAccountId, type AccountId } from './account.js';
import { createLogger } from './logger.js';

const log = createLogger('FocusFilterFile');

/**
 * focus-filter-file.ts
 *
 * The two things reading the Focus filter needs from outside Node.
 *
 * The App Intents extension writes `focus-filter.json` into the App Group container and
 * then posts a distributed notification, because it is sandboxed and cannot call into the
 * app. Node can neither resolve that container nor observe that centre, so both arrive
 * through the native addon and are injected here.
 */
export interface FocusNotificationSource {
  /** One callback slot; a second registration is ignored by the addon. */
  setFocusCallback?(callback: () => void): void;
  focusWatch?(notificationName: string): void;
}

/**
 * Reads the first of `candidates` that exists, as the extension wrote it.
 *
 * The candidates are ordered most specific first, and a null entry is one this build
 * cannot use rather than an error: an unsigned build carries no App Group, so the
 * container path is null and only the legacy location remains.
 *
 * Null means no filter, which is the ordinary case on a machine where no Focus has ever
 * carried one. A file that exists but cannot be parsed is also null, and deliberately so:
 * holding the previous filter would silence accounts with nothing left on disk to explain
 * why and no Focus change coming to lift it.
 */
export function readFocusFilterFile(candidates: (string | null)[]): Record<string, unknown> | null {
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (!fs.existsSync(candidate)) continue;

    try {
      const text = fs.readFileSync(candidate, 'utf8');
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      log.error(`${candidate} is not a JSON object; clearing the filter`);
      return null;
    } catch (err) {
      log.error(`${candidate} could not be read; clearing the filter:`, err);
      return null;
    }
  }

  return null;
}

/**
 * Watches for the extension rewriting the filter, and calls `onChange` when it might have.
 *
 * The notification says when and the file says what: it carries no payload, because a
 * sandboxed process cannot deliver a `userInfo` dictionary over `DistributedNotificationCenter`.
 * So the callback is told nothing and the caller re-reads the file.
 *
 * Returns whether the watch was established, so a build with no native addon can say so
 * rather than appearing to work and never updating.
 */
export function watchFocusFilterNotification(
  source: FocusNotificationSource,
  notificationName: string,
  onChange: () => void,
): boolean {
  if (!source.setFocusCallback || !source.focusWatch) {
    log.warn('The native addon cannot observe Focus changes; the filter is read once at launch');
    return false;
  }

  source.setFocusCallback(onChange);
  source.focusWatch(notificationName);
  return true;
}

/** Parses account ids from a Focus filter array, counting the entries that name none. */
export function parseAccountIdList(raw: unknown): { ids: AccountId[]; invalid: number } {
  const values = Array.isArray(raw) ? (raw as unknown[]) : [];
  const ids: AccountId[] = [];
  let invalid = 0;
  for (const value of values) {
    const id = parseAccountId(value);
    if (id) ids.push(id);
    else invalid += 1;
  }
  return { ids, invalid };
}

/**
 * Drops entries naming accounts this app no longer has. An undefined account id means the
 * entry names no account at all, such as a calendar key without a separator, and is kept.
 * An empty live list means the accounts are not known yet, so nothing is pruned.
 */
export function pruneFocusFilterEntries<T>(
  entries: readonly T[],
  liveAccountIds: readonly AccountId[],
  accountIdOf: (entry: T) => AccountId | undefined,
): T[] {
  const live = new Set(liveAccountIds);
  if (live.size === 0) return [...entries];
  return entries.filter((entry) => {
    const id = accountIdOf(entry);
    return id === undefined || live.has(id);
  });
}
