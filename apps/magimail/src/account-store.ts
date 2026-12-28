import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { type AccountConfig, newAccountId, parseAccountId } from '@magic-apps/core';
import { createLogger } from '@magic-apps/core/logger';
import { appGroupContainerPath } from './native-widgets.js';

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

/**
 * Starting colours for new accounts, taken in turn so two do not arrive the
 * same. Only a starting point — any colour can be changed afterwards.
 */
export const ACCOUNT_COLORS = [
  '#3b82f6',
  '#a855f7',
  '#22c55e',
  '#f97316',
  '#ef4444',
  '#eab308',
  '#f472b6',
  '#78716c',
] as const;

/** The first colour no existing account uses. */
export function nextAccountColor(existing: ReadonlyArray<{ color: string }>): string {
  const used = new Set(existing.map((account) => account.color));
  return (
    ACCOUNT_COLORS.find((color) => !used.has(color)) ??
    ACCOUNT_COLORS[existing.length % ACCOUNT_COLORS.length]
  );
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
