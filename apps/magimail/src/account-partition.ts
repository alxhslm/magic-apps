import { session } from 'electron';
import type { AccountConfig } from '@magic-apps/core';
import { createLogger } from '@magic-apps/core/logger';

const log = createLogger('Accounts');

/**
 * Clears one account's partition cookies and storage. Needs no view, so it works with no
 * window. An account id is never reused, so the partition is never signed in to again; the
 * directory itself is swept on the next launch.
 */
export function clearAccountPartition(account: AccountConfig): void {
  const ses = session.fromPartition(account.partition);
  void ses.clearStorageData().catch((err: unknown) => {
    log.warn(`Could not clear the session for the removed account ${account.id}:`, err);
  });
  void ses.clearCache().catch(() => {});
}
