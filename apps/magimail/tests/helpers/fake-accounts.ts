import type { AccountId } from '@magic-apps/core';
import type { AccountConfig } from '@magic-apps/core';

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

/** Deep-cloned per call so the manager owns its own copy. */
export function makeFakeAccounts(accounts: AccountConfig[] = FAKE_ACCOUNTS): AccountConfig[] {
  return structuredClone(accounts);
}
