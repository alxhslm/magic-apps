import { BaseWindow } from 'electron';
import type { AccountId } from '@magic-apps/core';
import { parseMailtoUri } from '../../lib/mailto.js';
import { type AccountsManager } from './accounts-manager.js';
import { chooseComposeAccount, type AccountPickerSettingsStore } from './account-picker.js';
import { uiString } from '../../lib/strings.js';

/**
 * Asks which account to compose from, switches to it, and returns its id, or null if cancelled.
 */
export async function pickAccount(
  accountsManager: AccountsManager,
  mainWindow: BaseWindow | null | undefined,
  settingsStore: AccountPickerSettingsStore,
  detail?: string,
): Promise<AccountId | null> {
  const account = await chooseComposeAccount(accountsManager, settingsStore, {
    parentWindow: mainWindow,
    detail,
  });
  if (!account) return null;
  if (account.id !== accountsManager.getActiveAccountId()) {
    accountsManager.switchAccount(account.id);
  }
  return account.id;
}

/**
 * Handles incoming mailto: protocol URLs by opening Gmail's native
 * compose pop-out with fields pre-filled via URL params.
 */
export async function handleMailtoUrl({
  url,
  accountsManager,
  mainWindow,
  settingsStore,
}: {
  url: string;
  accountsManager: AccountsManager;
  mainWindow?: BaseWindow | null;
  settingsStore: AccountPickerSettingsStore;
}): Promise<void> {
  if (!url || !url.startsWith('mailto:')) return;

  const recipient =
    url.substring(7).split('?')[0] || uiString('dialog.composeAccount.recipientFallback');
  const picked = await pickAccount(
    accountsManager,
    mainWindow,
    settingsStore,
    uiString('dialog.composeAccount.mailtoDetail', { recipient }),
  );
  if (!picked) return;
  const params = parseMailtoUri(url);
  const fields = {
    to: params.to || undefined,
    cc: params.cc || undefined,
    bcc: params.bcc || undefined,
    subject: params.subject || undefined,
    body: params.body || undefined,
  };

  const hasFields = Object.values(fields).some(Boolean);
  await accountsManager.triggerComposePopout(hasFields ? fields : undefined, picked);
}
