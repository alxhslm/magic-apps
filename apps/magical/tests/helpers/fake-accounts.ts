import type { AccountId } from '@magic-apps/core';
import type { CalendarAccount } from '../../src/main/owners/accounts/accounts.js';
import { AccountStore } from '../../src/main/owners/accounts/account-store.js';

/** The accounts a test starts from, unless it passes its own list. */
export const FAKE_ACCOUNTS: CalendarAccount[] = [
  {
    id: 'account_personal' as AccountId,
    name: 'Personal',
    partition: 'persist:magical_personal',
    color: '#a855f7',
  },
];

/**
 * Deep-cloned per call so each test starts from its own records.
 */
export function makeFakeAccounts(accounts: CalendarAccount[] = FAKE_ACCOUNTS): CalendarAccount[] {
  return structuredClone(accounts);
}

/** A store seeded with fresh fake accounts, without reading the accounts file. */
export function makeAccountStore(accounts: CalendarAccount[] = FAKE_ACCOUNTS): AccountStore {
  return new AccountStore(makeFakeAccounts(accounts));
}
