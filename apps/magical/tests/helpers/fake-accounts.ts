import { DEFAULT_ACCOUNTS, type CalendarAccount } from '../../src/accounts.js';

/**
 * The accounts a fresh install starts from, deep-cloned per call so the manager
 * owns its own copy.
 *
 * Mirrors what `main.ts` hands the manager (the accounts file read). A test
 * that needs a specific list passes it in.
 */
export function makeFakeAccounts(
  accounts: CalendarAccount[] = DEFAULT_ACCOUNTS,
): CalendarAccount[] {
  return structuredClone(accounts);
}
