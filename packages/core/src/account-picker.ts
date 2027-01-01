import { dialog, type BaseWindow } from 'electron';

import type { AccountId } from './account.js';

export interface AccountPickerChoice<T extends { id: AccountId; name: string }> {
  accounts: readonly T[];
  activeAccountId: AccountId | undefined;
  parentWindow?: BaseWindow | null;
  title: string;
  message: string;
  detail: string;
  cancelLabel: string;
  accountButtonLabel: (name: string) => string;
}

/**
 * Asks which account an action applies to.
 *
 * The caller decides when an account can be assumed without asking; this only presents the
 * alert and turns the response back into an account, returning null when cancelled.
 */
export async function chooseAccountFromDialog<T extends { id: AccountId; name: string }>(
  choice: AccountPickerChoice<T>,
): Promise<T | null> {
  const { accounts, activeAccountId, parentWindow } = choice;
  const active = accounts.find((account) => account.id === activeAccountId) ?? null;
  const parent = parentWindow && !parentWindow.isDestroyed() ? parentWindow : null;

  const buttons = accounts.map((account) => choice.accountButtonLabel(account.name));
  buttons.push(choice.cancelLabel);

  const options = {
    type: 'question' as const,
    buttons,
    defaultId: Math.max(
      0,
      accounts.findIndex((account) => account.id === active?.id),
    ),
    cancelId: accounts.length,
    title: choice.title,
    message: choice.message,
    detail: choice.detail,
  };

  const { response } = parent
    ? await dialog.showMessageBox(parent, options)
    : await dialog.showMessageBox(options);

  if (response < 0 || response >= accounts.length) return null;
  return accounts[response];
}
