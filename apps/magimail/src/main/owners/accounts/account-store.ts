import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { type AccountConfig, type AccountId, newAccountId, parseAccountId } from '@magic-apps/core';
import { createLogger } from '@magic-apps/core/logger';
import { appGroupContainerPath } from '../../native/native-widgets.js';

const log = createLogger('Accounts');

const ACCOUNTS_FILENAME = 'accounts.json';

/**
 * Where the App Intents extension reads the account list for the Focus Filter
 * picker.
 *
 * In the App Group container, which the app and the extension are both entitled
 * for. Application Support is only the pre-group fallback, for a build whose
 * signature carries no group.
 */
function getAccountsPath(): string {
  const group = appGroupContainerPath();
  if (group) return path.join(group, ACCOUNTS_FILENAME);
  return legacyAccountsPath();
}

/** The pre-group location, read once to migrate an existing install. */
function legacyAccountsPath(): string {
  const userData =
    typeof app?.getPath === 'function' ? app.getPath('userData') : '/tmp/magimail-accounts';
  return path.join(userData, ACCOUNTS_FILENAME);
}

/**
 * The field an entry needs and lacks, or null when it is usable.
 *
 * Only `id` and `partition` are required: they are what the lookup and the Chromium session
 * depend on. An entry missing either cannot be kept; one missing only its display name or
 * colour is kept, because dropping it would orphan a session the sweep then deletes.
 */
function accountProblem(entry: unknown): string | null {
  if (!entry || typeof entry !== 'object') return 'not an object';
  const candidate = entry as Record<string, unknown>;
  if (!parseAccountId(candidate.id)) return 'no id';
  if (typeof candidate.partition !== 'string' || candidate.partition === '') return 'no partition';
  return null;
}

/** Parses one accounts file, or null when it is absent or unreadable. */
function readAccountsFile(filePath: string): AccountConfig[] | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!Array.isArray(data)) {
      log.warn('accounts.json is not a list; ignoring it');
      return null;
    }
    const accounts: AccountConfig[] = [];
    data.forEach((entry, index) => {
      const problem = accountProblem(entry);
      if (problem) {
        log.warn(`Ignoring accounts.json entry ${index}: ${problem}`);
        return;
      }
      const account = entry as AccountConfig;
      const id = parseAccountId(account.id);
      if (!id) return;
      accounts.push({
        ...account,
        id,
        name: typeof account.name === 'string' && account.name ? account.name : id,
        color: typeof account.color === 'string' && account.color ? account.color : '#039be5',
        unreadCount: typeof account.unreadCount === 'number' ? account.unreadCount : 0,
      });
    });
    return accounts.length > 0 ? accounts : null;
  } catch (err) {
    log.error('accounts.json could not be read:', err);
  }
  return null;
}

export function loadAccounts(): AccountConfig[] {
  const group = appGroupContainerPath();
  if (group) {
    const primary = path.join(group, ACCOUNTS_FILENAME);
    const fromGroup = readAccountsFile(primary);
    if (fromGroup) {
      // A file written before the counts moved to `unread-count-store` still
      // carries them. Rewrite it once, so no plaintext copy of a count survives.
      if (fromGroup.some((account) => 'unreadCount' in account)) saveAccounts(fromGroup);
      return fromGroup;
    }
    // First run with the group: copy the old file into the group so the Focus
    // Filter picker is not empty until the user next changes an account.
    const fromLegacy = readAccountsFile(legacyAccountsPath());
    if (fromLegacy) {
      try {
        fs.writeFileSync(primary, JSON.stringify(sharedFields(fromLegacy), null, 2), 'utf8');
        log.info('Migrated accounts.json into the App Group container');
      } catch (err) {
        log.warn('Could not migrate accounts.json into the App Group container:', err);
      }
      return fromLegacy;
    }
  } else {
    const fromLegacy = readAccountsFile(legacyAccountsPath());
    if (fromLegacy) return fromLegacy;
  }
  return [];
}

/**
 * The account list without the unread counts.
 *
 * This file is shared with the App Intents extension, which reads it for the
 * Focus Filter picker and cannot decrypt, so it carries the account list and
 * nothing else. `unread-count-store` keeps the counts, sealed.
 */
function sharedFields(
  accounts: AccountConfig[],
): Omit<AccountConfig, 'unreadCount' | 'badgeUnreadCount'>[] {
  return accounts.map(({ unreadCount: _total, badgeUnreadCount: _badge, ...rest }) => rest);
}

export function saveAccounts(accounts: AccountConfig[]): void {
  try {
    const filePath = getAccountsPath();
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    // The counts are left out: this file is shared with the App Intents extension,
    // which reads it for the Focus Filter picker and cannot decrypt, so it carries
    // the account list and nothing else. `unread-count-store` keeps the counts,
    // sealed.
    const shared = accounts.map(
      ({ unreadCount: _total, badgeUnreadCount: _badge, ...rest }) => rest,
    );
    fs.writeFileSync(filePath, JSON.stringify(shared, null, 2), 'utf8');
  } catch (err) {
    // Adding an account logs success before this runs, so without the line the
    // log says the account was added and it is gone after a restart.
    log.error('accounts.json could not be written; this change will not survive:', err);
  }
}

export function createNewAccount(name: string, color: string): AccountConfig {
  const id = newAccountId();
  const partition = `persist:magimail_${id}`;
  return {
    id,
    name,
    partition,
    color,
    unreadCount: 0,
  };
}

/** What changed in the configured account list. */
export type AccountChange =
  | { type: 'added'; account: AccountConfig }
  | { type: 'removed'; account: AccountConfig }
  | { type: 'updated'; accountId?: AccountId }
  | { type: 'reordered' };

type AccountChangeListener = (change: AccountChange) => void;

/**
 * The app's configured accounts and the only writer of `accounts.json`.
 *
 * Owned by main for the life of the process, not by the main window. Unread counts
 * live on the same records so a window rebuilt from the dock starts from the current
 * count rather than re-reading the file; they are runtime state, so `updateRuntime`
 * changes them without persisting or announcing a configuration change.
 */
export class AccountStore {
  private accounts: AccountConfig[];
  private readonly listeners = new Set<AccountChangeListener>();

  constructor(accounts: AccountConfig[] = loadAccounts()) {
    this.accounts = accounts;
  }

  /** The canonical array, not a copy; mutations go through the methods below. */
  list(): AccountConfig[] {
    return this.accounts;
  }

  get(accountId: AccountId): AccountConfig | undefined {
    return this.accounts.find((a) => a.id === accountId);
  }

  add(account: AccountConfig): void {
    this.accounts.push(account);
    this.persist();
    this.emit({ type: 'added', account });
  }

  remove(accountId: AccountId): AccountConfig | undefined {
    const index = this.accounts.findIndex((a) => a.id === accountId);
    if (index === -1) return undefined;
    const [account] = this.accounts.splice(index, 1);
    this.persist();
    this.emit({ type: 'removed', account });
    return account;
  }

  /** Applies one configuration change, persists it and announces it. */
  update(accountId: AccountId, change: (account: AccountConfig) => void): boolean {
    const account = this.get(accountId);
    if (!account) return false;
    change(account);
    this.persist();
    this.emit({ type: 'updated', accountId });
    return true;
  }

  /** Changes process-local state on an account without writing or announcing it. */
  updateRuntime(accountId: AccountId, change: (account: AccountConfig) => void): void {
    const account = this.get(accountId);
    if (account) change(account);
  }

  reorder(accountIds: AccountId[]): boolean {
    const reordered = accountIds
      .map((id) => this.get(id))
      .filter((a): a is AccountConfig => a !== undefined);
    if (reordered.length !== this.accounts.length) return false;
    this.accounts = reordered;
    this.persist();
    this.emit({ type: 'reordered' });
    return true;
  }

  /**
   * Writes the list back after a caller mutated the canonical array in place.
   *
   * This is the seam `AccountChrome` uses to save a learned address.
   */
  save(accounts: AccountConfig[]): void {
    if (accounts !== this.accounts) this.accounts = accounts;
    this.persist();
    this.emit({ type: 'updated' });
  }

  onChanged(listener: AccountChangeListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private persist(): void {
    saveAccounts(this.accounts);
  }

  private emit(change: AccountChange): void {
    for (const listener of this.listeners) listener(change);
  }
}
