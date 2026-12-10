import { DEFAULT_ACCOUNTS, type AccountConfig } from '@magic-apps/core';

/**
 * The accounts a fresh install starts from, deep-cloned per call so the manager
 * owns its own copy.
 *
 * Mirrors what `main.ts` hands the manager (the accounts file read, counts
 * applied). A test that needs a specific list passes it in.
 */
export function makeFakeAccounts(accounts: AccountConfig[] = DEFAULT_ACCOUNTS): AccountConfig[] {
  return structuredClone(accounts);
}
