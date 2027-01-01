import { describe, it, expect } from 'vitest';
import type { NotificationCategory } from '../../src/lib/constants.js';
import {
  absentCategoriesForAccount,
  countedCategoryTotal,
  effectiveUnreadForAccount,
  isCategoryCounted,
  mergeCategoryCounts,
} from '../../src/lib/unread-categories.js';

const QUIET_FORUMS = {
  primary: 'loud',
  updates: 'silent',
  promotions: 'badge',
  social: 'badge',
  forums: 'off',
};

const countsOf = (entries: [NotificationCategory, number][]) => new Map(entries);

describe('countedCategoryTotal', () => {
  it('leaves out the categories the settings turned off', () => {
    const counts = countsOf([
      ['primary', 1],
      ['updates', 2],
      ['promotions', 3],
      ['social', 4],
      ['forums', 5],
    ]);
    expect(countedCategoryTotal(counts, QUIET_FORUMS)).toBe(10);
  });

  it('counts a category the settings do not mention', () => {
    // Only an explicit `off` silences a category; a settings file that predates one counts it.
    expect(countedCategoryTotal(countsOf([['updates', 2]]), {})).toBe(2);
  });

  it('is zero with no counts at all', () => {
    expect(countedCategoryTotal(new Map(), QUIET_FORUMS)).toBe(0);
  });
});

describe('isCategoryCounted', () => {
  it('reads a missing setting as counted and only off as silent', () => {
    expect(isCategoryCounted('social', QUIET_FORUMS)).toBe(true);
    expect(isCategoryCounted('forums', QUIET_FORUMS)).toBe(false);
    expect(isCategoryCounted('forums', undefined)).toBe(true);
  });
});

describe('effectiveUnreadForAccount', () => {
  const known = { hasState: true, total: 7, rawFullCount: 7 };
  const unread = { hasState: false, total: 0, rawFullCount: null };

  it('prefers the ledger once it has state', () => {
    expect(effectiveUnreadForAccount(known, 3, 4)).toBe(7);
  });

  it('keeps the stored count when the ledger knows nothing yet', () => {
    expect(effectiveUnreadForAccount(unread, 3)).toBe(3);
  });

  it('takes the cache total before the first feed reports a fullcount', () => {
    expect(effectiveUnreadForAccount(unread, 3, 5)).toBe(5);
  });

  it('keeps the stored count when the cache counted nothing', () => {
    expect(effectiveUnreadForAccount(unread, 3, 0)).toBe(3);
  });

  it('keeps the stored count once a feed has reported a fullcount', () => {
    const reported = { hasState: false, total: 0, rawFullCount: 12 };
    expect(effectiveUnreadForAccount(reported, 3, 5)).toBe(3);
  });

  it('keeps the stored count with no source to ask', () => {
    expect(effectiveUnreadForAccount(undefined, 3, 5)).toBe(3);
  });
});

describe('absentCategoriesForAccount', () => {
  it('asks for the counted categories the page does not show', () => {
    expect(
      absentCategoriesForAccount({ presentCategories: ['inbox'] }, undefined, QUIET_FORUMS),
    ).toEqual(['updates', 'promotions', 'social']);
  });

  it('asks for nothing when the page shows every counted tab', () => {
    expect(
      absentCategoriesForAccount(
        { presentCategories: ['inbox', 'updates', 'promotions', 'social'] },
        undefined,
        QUIET_FORUMS,
      ),
    ).toEqual([]);
  });

  it('asks for nothing when the settings name no category', () => {
    expect(absentCategoriesForAccount(undefined, undefined, {})).toEqual([]);
  });

  it('needs no sub-feed while an Inbox source answers', () => {
    expect(
      absentCategoriesForAccount({ presentCategories: ['inbox'] }, true, QUIET_FORUMS),
    ).toEqual([]);
  });

  it('asks for every counted category when no Inbox source answers', () => {
    expect(
      absentCategoriesForAccount(
        { presentCategories: ['inbox', 'updates', 'promotions', 'social'] },
        false,
        QUIET_FORUMS,
      ),
    ).toEqual(['updates', 'promotions', 'social']);
  });
});

describe('mergeCategoryCounts', () => {
  it('keeps a category the report leaves out', () => {
    const known = countsOf([
      ['primary', 2],
      ['social', 3],
    ]);
    const cacheDerived = new Set<NotificationCategory>();

    mergeCategoryCounts(known, cacheDerived, countsOf([['primary', 4]]), false);

    expect(known.get('primary')).toBe(4);
    expect(known.get('social')).toBe(3);
  });

  it('refuses to let the sub-feeds raise a category the cache counted', () => {
    const known = countsOf([
      ['primary', 0],
      ['social', 0],
    ]);
    const cacheDerived = new Set<NotificationCategory>();

    mergeCategoryCounts(
      known,
      cacheDerived,
      countsOf([
        ['primary', 0],
        ['social', 0],
      ]),
      true,
    );
    // The account-wide social feed counts archived mail, which the cache does not.
    mergeCategoryCounts(known, cacheDerived, countsOf([['social', 1]]), false);

    expect(known.get('social')).toBe(0);
    expect(cacheDerived.has('social')).toBe(true);
  });

  it('lets a later cache read correct a category it counted before', () => {
    const known = new Map<NotificationCategory, number>();
    const cacheDerived = new Set<NotificationCategory>();

    mergeCategoryCounts(known, cacheDerived, countsOf([['social', 3]]), true);
    mergeCategoryCounts(known, cacheDerived, countsOf([['social', 0]]), true);

    expect(known.get('social')).toBe(0);
  });

  it('lets a cache read set a category only a sub-feed had reported', () => {
    const known = new Map<NotificationCategory, number>();
    const cacheDerived = new Set<NotificationCategory>();

    mergeCategoryCounts(known, cacheDerived, countsOf([['social', 1]]), false);
    mergeCategoryCounts(known, cacheDerived, countsOf([['social', 0]]), true);

    expect(known.get('social')).toBe(0);
    expect(cacheDerived.has('social')).toBe(true);
  });
});
