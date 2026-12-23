/** The store seams the shared account chrome depends on; each app keeps its own schema and files. */
import type { AccountId } from './account.js';

/** The settings the chrome reads and writes. */
export interface SettingsStore {
  loadSettings(): { lastActiveAccountId: string };
  saveSetting(key: 'lastActiveAccountId', value: string): void;
}

/** The account list the chrome reads and saves. */
export interface AccountStore<T extends { id: AccountId; email?: string }> {
  /** The app's own array, not a copy: a learned address is written into it before saving. */
  list(): T[];
  save(accounts: T[]): void;
}
