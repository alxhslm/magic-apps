import type { AccountId } from '@magic-apps/core';
import type { AccountConfig } from '@magic-apps/core';
import { AccountStore } from '../../src/main/owners/accounts/account-store.js';

/** The accounts a test starts from, unless it passes its own list. */
export const FAKE_ACCOUNTS: AccountConfig[] = [
  {
    id: 'account_personal' as AccountId,
    name: 'Personal',
    partition: 'persist:magimail_personal',
    color: '#a855f7',
    unreadCount: 0,
  },
];

/** Deep-cloned per call so each test starts from its own records. */
export function makeFakeAccounts(accounts: AccountConfig[] = FAKE_ACCOUNTS): AccountConfig[] {
  return structuredClone(accounts);
}

/** A store seeded with fresh fake accounts, without reading the accounts file. */
export function makeAccountStore(accounts: AccountConfig[] = FAKE_ACCOUNTS): AccountStore {
  return new AccountStore(makeFakeAccounts(accounts));
}
