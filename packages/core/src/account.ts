/**
 * An account id that is known to be present.
 *
 * The brand cannot be written by hand: `newAccountId()` mints one for a new account, and
 * `parseAccountId()` is the only way to turn an id arriving from disk, a link or the native
 * addon into one. A function taking `AccountId` therefore never has to defend against an
 * empty string or an unresolved lookup.
 */
declare const accountIdBrand: unique symbol;
export type AccountId = string & { readonly [accountIdBrand]: true };

/**
 * Starting colours for new accounts, taken in turn so two do not arrive the
 * same. Only a starting point — any colour can be changed afterwards.
 */
export const ACCOUNT_COLORS = [
  '#a855f7',
  '#3b82f6',
  '#22c55e',
  '#f97316',
  '#ec4899',
  '#14b8a6',
  '#eab308',
  '#78716c',
] as const;

/**
 * The first colour no existing account uses.
 *
 * By what is taken rather than by how many exist: indexing on `length` hands a
 * new account the colour of one just removed, so adding an account after a
 * deletion produces two rows the same.
 */
export function nextAccountColor(existing: ReadonlyArray<{ color: string }>): string {
  const used = new Set(existing.map((account) => account.color));
  return (
    ACCOUNT_COLORS.find((color) => !used.has(color)) ??
    ACCOUNT_COLORS[existing.length % ACCOUNT_COLORS.length]
  );
}

export interface AccountConfig {
  id: AccountId;
  name: string;
  partition: string;
  color: string; // Hex color for dot badge (e.g. #3b82f6)
  unreadCount: number;
  /**
   * Unread in categories the user has not silenced, for the dock badge.
   *
   * Optional so accounts saved before this existed load unchanged; a missing
   * value means "same as `unreadCount`" to every reader.
   */
  badgeUnreadCount?: number;
  email?: string;
  /** Whether this account requires authentication / re-signing in */
  needsAuth?: boolean;
  /** Target profile directory for Chromium browsers, or '_auto' to match by account email. */
  browserProfile?: string;
}

/**
 * A new account's id.
 *
 * A random uuid, not `<timestamp>_<counter>`. The counter starts at zero each launch, so
 * two accounts added in the same millisecond after a restart collide, and it is reused
 * after a deletion; the two apps could also mint the same value for different accounts.
 * A uuid needs no coordination, carries neither the created time nor the order, and is
 * unique across both apps. The `account_` prefix stays so nothing has to parse it.
 *
 * Accounts already on disk keep the id they were saved with.
 */
export function newAccountId(): AccountId {
  return `account_${globalThis.crypto.randomUUID()}` as AccountId;
}

/**
 * Parses an account id at a boundary, or undefined when there is none.
 *
 * Trims so a link or a stored id with accidental whitespace still resolves; an empty or
 * whitespace-only value names no account.
 */
export function parseAccountId(value: unknown): AccountId | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? (trimmed as AccountId) : undefined;
}

/**
 * Resolves an account from a list by its internal id or its email address.
 *
 * Matching by email allows cross-app links, Raycast, Alfred and Apple Shortcuts to
 * target an account by address without needing to know internal app-specific account ids.
 */
export function findAccountByIdOrEmail<T extends Pick<AccountConfig, 'id'> & { email?: string }>(
  accounts: T[],
  idOrEmail: string | undefined | null,
): T | undefined {
  if (!idOrEmail) return undefined;
  const direct = accounts.find((a) => a.id === idOrEmail);
  if (direct) return direct;
  const normalized = idOrEmail.trim().toLowerCase();
  return accounts.find((a) => a.email && a.email.trim().toLowerCase() === normalized);
}

/**
 * Calculates total aggregate unread email count across all account partitions
 */
export function calculateAggregateUnread(accounts: AccountConfig[]): number {
  return accounts.reduce((total, acc) => total + (acc.unreadCount > 0 ? acc.unreadCount : 0), 0);
}

/**
 * Aggregate unread for the dock badge.
 *
 * The dock badge is an attention surface, so it counts only categories the user
 * has not silenced. The menu bar, the tray and the widgets use
 * `calculateAggregateUnread`, because they answer what the mailbox holds.
 */
export function calculateAggregateBadge(accounts: AccountConfig[]): number {
  return accounts.reduce(
    (total, acc) =>
      total + (acc.badgeUnreadCount && acc.badgeUnreadCount > 0 ? acc.badgeUnreadCount : 0),
    0,
  );
}

/**
 * Updates unread count for a specific account and returns new list
 */
export function updateAccountUnread(
  accounts: AccountConfig[],
  accountId: AccountId,
  unreadCount: number,
  badgeUnreadCount: number = unreadCount,
): AccountConfig[] {
  return accounts.map((acc) =>
    acc.id === accountId
      ? {
          ...acc,
          unreadCount: Math.max(0, unreadCount),
          badgeUnreadCount: Math.max(0, badgeUnreadCount),
        }
      : acc,
  );
}

/**
 * Updates authentication-required status for a specific account and returns new list
 */
export function updateAccountAuth(
  accounts: AccountConfig[],
  accountId: AccountId,
  needsAuth: boolean,
): AccountConfig[] {
  return accounts.map((acc) => (acc.id === accountId ? { ...acc, needsAuth } : acc));
}
