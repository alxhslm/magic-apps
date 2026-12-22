/**
 * stores.ts
 *
 * The narrow seams the shared account chrome needs from the app that owns the stores.
 *
 * Not the schemas and not the files: both apps keep their own settings record, account record
 * and storage paths. These interfaces declare only the members a shared caller reads and
 * writes, so each app's store module satisfies them with the shape it already has.
 */

/**
 * The settings the shared chrome reads and writes.
 *
 * `lastActiveAccountId` is the only setting both apps share; everything else stays behind
 * the app's own settings type.
 */
export interface SettingsStore {
  loadSettings(): { lastActiveAccountId: string };
  saveSetting(key: 'lastActiveAccountId', value: string): void;
}

/**
 * The account list the shared chrome reads and updates.
 *
 * `list` returns the app's own array, not a copy: the chrome writes a learned address into
 * an entry and saves that same list.
 */
export interface AccountStore<T extends { id: string; email?: string }> {
  list(): T[];
  save(accounts: T[]): void;
}
