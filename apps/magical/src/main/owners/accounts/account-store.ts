import type { AccountId } from '@magic-apps/core';
import { loadAccounts, saveAccounts, type CalendarAccount } from './accounts.js';

/** What changed in the configured account list. */
export type AccountChange =
  | { type: 'added'; account: CalendarAccount }
  | { type: 'removed'; account: CalendarAccount }
  | { type: 'updated'; accountId?: AccountId }
  | { type: 'reordered' };

type AccountChangeListener = (change: AccountChange) => void;

/**
 * The app's configured accounts and the only writer of `accounts.json`.
 *
 * Owned by main for the life of the process, not by the main window. Everything
 * that reads account configuration asks this store; the window's `AccountsManager`
 * owns only the views and asks the store the same way.
 */
export class AccountStore {
  private accounts: CalendarAccount[];
  private readonly listeners = new Set<AccountChangeListener>();

  constructor(accounts: CalendarAccount[] = loadAccounts()) {
    this.accounts = accounts;
  }

  /** The canonical array, not a copy; mutations go through the methods below. */
  list(): CalendarAccount[] {
    return this.accounts;
  }

  get(accountId: AccountId): CalendarAccount | undefined {
    return this.accounts.find((a) => a.id === accountId);
  }

  add(account: CalendarAccount): void {
    this.accounts.push(account);
    this.persist();
    this.emit({ type: 'added', account });
  }

  remove(accountId: AccountId): CalendarAccount | undefined {
    const index = this.accounts.findIndex((a) => a.id === accountId);
    if (index === -1) return undefined;
    const [account] = this.accounts.splice(index, 1);
    this.persist();
    this.emit({ type: 'removed', account });
    return account;
  }

  /** Applies one change to an account, persists it and announces it. */
  update(accountId: AccountId, change: (account: CalendarAccount) => void): boolean {
    const account = this.get(accountId);
    if (!account) return false;
    change(account);
    this.persist();
    this.emit({ type: 'updated', accountId });
    return true;
  }

  reorder(accountIds: AccountId[]): boolean {
    const reordered = accountIds
      .map((id) => this.get(id))
      .filter((a): a is CalendarAccount => a !== undefined);
    if (reordered.length !== this.accounts.length) return false;
    this.accounts = reordered;
    this.persist();
    this.emit({ type: 'reordered' });
    return true;
  }

  /**
   * Writes the list back after a caller mutated the canonical array in place.
   *
   * This is the seam `AccountChrome` uses to save a learned address; the list it
   * passes is the store's own array.
   */
  save(accounts: CalendarAccount[]): void {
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
