import type { AccountId } from '@magic-apps/core';
import type { CalendarAccount } from '../../src/accounts.js';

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
 * Deep-cloned per call so the manager owns its own copy. Mirrors what
 * `main.ts` hands the manager (the accounts file read).
 */
export function makeFakeAccounts(accounts: CalendarAccount[] = FAKE_ACCOUNTS): CalendarAccount[] {
  return structuredClone(accounts);
}
