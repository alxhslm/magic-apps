import type { DomUnreadReport, NotificationCategory } from './constants.js';

/** Every Gmail tab, in the order the sidebar lists them. */
export const ALL_CATEGORIES: readonly NotificationCategory[] = [
  'primary',
  'updates',
  'promotions',
  'social',
  'forums',
];

/**
 * The tabs Gmail has a sub-feed of its own for.
 *
 * `primary` is absent by design: Gmail's tabs do not overlap, so a message in none of these
 * four is primary, and asking its sub-feed would cost a request to learn nothing.
 */
const SUB_FEED_CATEGORIES: readonly NotificationCategory[] = [
  'updates',
  'promotions',
  'social',
  'forums',
];

/** Whether the user's notification settings count a category at all. */
export function isCategoryCounted(
  category: NotificationCategory,
  notifications: Record<string, string> | undefined,
): boolean {
  return notifications?.[category] !== 'off';
}

/**
 * The sum of the counts given, leaving out the categories the notification settings turned off.
 *
 * What the map covers is the caller's business: one report's counts, or the last known count
 * per category. This adds up what it is handed and does not merge or fall back to anything.
 */
export function countedCategoryTotal(
  counts: ReadonlyMap<NotificationCategory, number>,
  notifications: Record<string, string> | undefined,
): number {
  let total = 0;
  for (const [category, count] of counts) {
    if (isCategoryCounted(category, notifications)) total += count;
  }
  return total;
}

/** What the ledger knows about an account's unread mail, enough to choose its count. */
export interface LedgerUnreadState {
  /** True once a feed or cache read has reached the ledger; before that it knows nothing. */
  hasState: boolean;
  /** The ledger's own unread total. */
  total: number;
  /** The root feed's `<fullcount>`, or null before the first feed. */
  rawFullCount: number | null;
}

/**
 * The unread count to show for an account.
 *
 * The ledger owns the number once it has any state. Until then the account record's last
 * count stands, except when a cache read has counted the categories and no feed has
 * reported a `fullcount`: the cache is then the only input there is, so it speaks for the
 * account rather than the number left over from the last launch.
 */
export function effectiveUnreadForAccount(
  ledger: LedgerUnreadState | undefined,
  storedUnreadCount: number,
  cacheTotal?: number,
): number {
  if (!ledger) return storedUnreadCount;
  if (ledger.hasState) return ledger.total;
  if (ledger.rawFullCount === null && cacheTotal !== undefined && cacheTotal > 0) return cacheTotal;
  return storedUnreadCount;
}

/**
 * The categories whose unread mail the Atom sub-feeds must be asked for.
 *
 * A category counts here only when the settings name it and do not turn it off, because an
 * unset category is not one the user asked to be told about. Such a category needs its own
 * sub-feed while the open page does not show it: folded under Categories, collapsed under
 * More, or never rendered. An account with no Inbox source has no category counts of its
 * own, so every counted category needs the sub-feeds whatever the sidebar shows.
 */
export function absentCategoriesForAccount(
  report: Pick<DomUnreadReport, 'presentCategories'> | undefined,
  inboxSourceAvailable: boolean | undefined,
  notifications: Record<string, string> | undefined,
): NotificationCategory[] {
  const present = new Set(report?.presentCategories ?? []);
  return SUB_FEED_CATEGORIES.filter((category) => {
    const setting = notifications?.[category];
    if (!setting || setting === 'off') return false;
    return (
      inboxSourceAvailable !== true && (inboxSourceAvailable === false || !present.has(category))
    );
  });
}

/**
 * Folds one category report into what is already known for the account.
 *
 * Merge, never replace: a round that fetched two sub-feeds must not erase what the other
 * three were last known to be, so a category the report leaves out keeps its count. A
 * count the inbox cache gave a category wins over the Atom sub-feed, which counts archived
 * mail as well, so the account-wide feed cannot raise a category the cache has counted.
 */
export function mergeCategoryCounts(
  known: Map<NotificationCategory, number>,
  cacheDerived: Set<NotificationCategory>,
  counts: ReadonlyMap<NotificationCategory, number>,
  isFromCache: boolean,
): void {
  for (const [category, count] of counts) {
    if (isFromCache) {
      cacheDerived.add(category);
      known.set(category, count);
    } else if (!cacheDerived.has(category)) {
      known.set(category, count);
    }
  }
}
