import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
  MAIN_FEED_KEY,
  buildCategoryFetchExpression,
  categoryRequests,
  runCategoriesCanary,
} from './gmail-categories.mjs';

/**
 * The parser and the resolver are Magimail's build, which a test run does not have. What these
 * tests exercise is the canary's own side of the contract: a resolver that files ids by the
 * sub-feed holding them and answers primary for the rest, and answers carrying JSON the stub
 * parser can read back.
 */
const CATEGORIES = ['updates', 'social', 'promotions', 'forums'];

/** The sub-feed each category is read from, as Magimail spells it. */
const FEED_PATHS = {
  updates: '^smartlabel_notification',
  social: '^smartlabel_social',
  promotions: '^smartlabel_promo',
  forums: '^smartlabel_group',
};

const toGmailUrlId = (messageId) =>
  /^\d{17,}$/.test(messageId) ? BigInt(messageId).toString(16) : messageId;

const pollerStub = (overrides = {}) => ({
  LOOKUP_CATEGORIES: CATEGORIES,
  categoryFeedUrl: (category) =>
    `https://mail.google.com/mail/feed/atom/${encodeURIComponent(FEED_PATHS[category])}`,
  parseAtomXml: (text) => JSON.parse(text),
  toGmailUrlId,
  resolveMessageCategory: (id, idsByCategory) => {
    for (const category of CATEGORIES) {
      if (idsByCategory.get(category)?.has(id)) return category;
    }
    return 'primary';
  },
  ...overrides,
});

const SECRET_ID = '1873497444986126337';
const OTHER_ID = '1873497444986126338';

const entry = (overrides = {}) => ({
  id: SECRET_ID,
  threadId: toGmailUrlId(SECRET_ID),
  from: 'Secret Sender <sender@example.com>',
  subject: 'Secret Subject',
  snippet: 'Secret snippet',
  link: `https://mail.google.com/mail?message_id=${SECRET_ID}&view=conv`,
  issued: '2026-01-05T09:00:00Z',
  modified: '2026-01-05T09:00:01Z',
  ...overrides,
});

const feed = (entries = [], fullCount = entries.length) => ({
  fullCount,
  feedModified: '2026-01-05T09:00:00Z',
  entries,
});

const answerOf = (value) => ({ ok: true, status: 200, text: JSON.stringify(value) });

/** The answers the signed-in mail page gives: the main feed and every sub-feed. */
function answersOf({ main = feed([entry()]), categories = {}, override = {} } = {}) {
  const answers = { [MAIN_FEED_KEY]: answerOf(main) };
  for (const category of CATEGORIES) {
    answers[category] = answerOf(categories[category] ?? feed([]));
  }
  return { ...answers, ...override };
}

function collector() {
  const lines = [];
  const push = (...args) =>
    lines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  return { lines, log: push, logError: push };
}

async function runOn({ answers = answersOf(), poller = pollerStub(), transportError } = {}) {
  const output = collector();
  const result = await runCategoriesCanary({
    transport: async () =>
      transportError ? { ok: false, status: 0, transportError } : { answers },
    poller,
    log: output.log,
    logError: output.logError,
  });
  return { ...result, output: output.lines.join('\n') };
}

describe('the requests the check asks the mail page for', () => {
  it('asks for the main feed and each sub-feed the poller reads, once each', () => {
    const requests = categoryRequests(pollerStub());

    expect(requests).toEqual([
      { key: MAIN_FEED_KEY, url: '/mail/feed/atom' },
      {
        key: 'updates',
        url: 'https://mail.google.com/mail/feed/atom/%5Esmartlabel_notification',
      },
      { key: 'social', url: 'https://mail.google.com/mail/feed/atom/%5Esmartlabel_social' },
      { key: 'promotions', url: 'https://mail.google.com/mail/feed/atom/%5Esmartlabel_promo' },
      { key: 'forums', url: 'https://mail.google.com/mail/feed/atom/%5Esmartlabel_group' },
    ]);
  });

  it('names a build that predates the category addresses rather than asking for nothing', () => {
    expect(() => categoryRequests({ LOOKUP_CATEGORIES: CATEGORIES })).toThrow(
      /carries no categoryFeedUrl/,
    );
  });

  it('asks each feed from inside the page with that page’s cookies and no cache', async () => {
    const asked = [];
    const window = {
      fetch: async (url, init) => {
        asked.push({ url, init });
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ fullCount: 0, entries: [] }),
        };
      },
    };

    const answers = await vm.runInNewContext(
      buildCategoryFetchExpression([
        { key: 'main', url: '/mail/feed/atom' },
        {
          key: 'updates',
          url: 'https://mail.google.com/mail/feed/atom/%5Esmartlabel_notification',
        },
      ]),
      { window },
    );

    expect(asked.map((one) => one.url)).toEqual([
      '/mail/feed/atom',
      'https://mail.google.com/mail/feed/atom/%5Esmartlabel_notification',
    ]);
    expect(asked[0].init.cache).toBe('no-store');
    expect(asked[0].init.credentials).toBe('include');
    expect(Object.keys(answers).sort()).toEqual(['main', 'updates']);
    expect(answers.main.status).toBe(200);
  });

  it('reports a page fetch that throws as an answer with no status', async () => {
    const window = {
      fetch: async () => {
        throw new Error('CORS blocked');
      },
    };

    const answers = await vm.runInNewContext(
      buildCategoryFetchExpression([{ key: 'updates', url: '/feed' }]),
      { window },
    );

    expect(answers.updates).toEqual({ ok: false, status: 0, error: 'Error: CORS blocked' });
  });
});

describe('running the category check', () => {
  it('passes a primary-only inbox, skipping every category the inbox holds nothing in', async () => {
    const result = await runOn();

    expect(result.exitCode).toBe(0);
    expect(result.reason).toBe('passed');
    expect(result.checks.map((check) => check.name)).toEqual([
      'Category Sub-feeds',
      'Category: Updates',
      'Category: Social',
      'Category: Promotions',
      'Category: Forums',
      'Category Ids',
      'Classification',
    ]);
    const skipped = result.checks.filter((check) => check.status === 'skip').map((c) => c.name);
    expect(skipped).toEqual([
      'Category: Updates',
      'Category: Social',
      'Category: Promotions',
      'Category: Forums',
      'Category Ids',
    ]);
    expect(result.output).toContain('4 of 4 category sub-feeds answered with a readable fullcount');
    expect(result.output).toContain('classified 1 entry(s): primary 1, updates 0');
    expect(result.output).toContain('the inbox holds no unread mail in ^smartlabel_notification');
    expect(result.output).not.toContain('Secret Subject');
    expect(result.output).not.toContain('Secret snippet');
    expect(result.output).not.toContain('sender@example.com');
    expect(result.output).not.toContain(SECRET_ID);
  });

  it('reads a category the inbox holds unread mail in and classifies its message there', async () => {
    const result = await runOn({
      answers: answersOf({
        main: feed([entry(), entry({ id: OTHER_ID, threadId: toGmailUrlId(OTHER_ID) })]),
        categories: { updates: feed([entry()]) },
      }),
    });

    expect(result.exitCode).toBe(0);
    const updates = result.checks.find((check) => check.name === 'Category: Updates');
    expect(updates.status).toBe('pass');
    expect(updates.detail).toBe('read 1 unread message(s) in ^smartlabel_notification');
    expect(result.checks.find((check) => check.name === 'Category Ids').status).toBe('pass');
    expect(result.output).toContain('classified 2 entry(s): primary 1, updates 1');
  });

  it('fails a sub-feed that did not answer, naming it, and withholds classification', async () => {
    const result = await runOn({
      answers: answersOf({
        override: { social: { ok: false, status: 500, text: '' } },
      }),
    });

    expect(result.exitCode).toBe(1);
    expect(result.reason).toBe('failed');
    const subFeeds = result.checks.find((check) => check.name === 'Category Sub-feeds');
    expect(subFeeds.status).toBe('fail');
    expect(subFeeds.detail).toContain('social sub-feed answered 500');
    const classification = result.checks.find((check) => check.name === 'Classification');
    expect(classification.status).toBe('skip');
    expect(classification.detail).toContain('would not classify this round either');
  });

  it('fails a sub-feed with no readable fullcount', async () => {
    const result = await runOn({
      answers: answersOf({ override: { forums: answerOf({ entries: [] }) } }),
    });

    expect(result.exitCode).toBe(1);
    expect(result.checks.find((check) => check.name === 'Category Sub-feeds').detail).toContain(
      'forums sub-feed carries no readable fullcount',
    );
  });

  it('fails a sub-feed that lists more entries than its own fullcount', async () => {
    const result = await runOn({
      answers: answersOf({ categories: { social: feed([entry()], 0) } }),
    });

    expect(result.exitCode).toBe(1);
    expect(result.checks.find((check) => check.name === 'Category Sub-feeds').detail).toContain(
      'more entries (1) than its fullcount (0)',
    );
  });

  it('fails a sub-feed entry whose id or Gmail URL form is not readable', async () => {
    const result = await runOn({
      answers: answersOf({
        categories: { promotions: feed([entry({ threadId: SECRET_ID })]) },
      }),
    });

    expect(result.exitCode).toBe(1);
    const ids = result.checks.find((check) => check.name === 'Category Ids');
    expect(ids.status).toBe('fail');
    expect(ids.detail).toContain('threadId is not the Gmail URL form of its id');
  });

  it('fails a message whose sub-feed category is not the one the resolver names', async () => {
    const result = await runOn({
      answers: answersOf({ categories: { social: feed([entry()]) } }),
      poller: pollerStub({
        // A resolver that files this id under another category: the two feeds no longer agree.
        resolveMessageCategory: (id, ids) =>
          ids.get('updates')?.has(id) || id === SECRET_ID ? 'updates' : 'primary',
      }),
    });

    expect(result.exitCode).toBe(1);
    const classification = result.checks.find((check) => check.name === 'Classification');
    expect(classification.status).toBe('fail');
    expect(classification.detail).toContain('resolved to updates');
  });

  it('reports a 401 from any feed as an expired session rather than as drift', async () => {
    const result = await runOn({
      answers: answersOf({ override: { forums: { ok: false, status: 401, text: '' } } }),
    });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('auth-expired');
    expect(result.checks).toEqual([]);
  });

  it('reports a sign-in page in place of a feed as an expired session', async () => {
    const result = await runOn({
      answers: answersOf({
        override: { social: { ok: true, status: 200, text: '<html>ServiceLogin</html>' } },
      }),
    });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('auth-expired');
  });

  it('reports an HTML main feed with no feed in it as an expired session', async () => {
    const result = await runOn({
      answers: answersOf({
        override: {
          main: { ok: true, status: 200, text: '<!DOCTYPE html><html><body>Sign in</body></html>' },
        },
      }),
      poller: pollerStub({
        parseAtomXml: () => ({ fullCount: null, entries: [] }),
      }),
    });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('auth-expired');
  });

  it('reports a non-OK main feed as an HTTP error', async () => {
    const result = await runOn({
      answers: answersOf({ override: { main: { ok: false, status: 500, text: '' } } }),
    });

    expect(result.exitCode).toBe(1);
    expect(result.reason).toBe('http-error');
  });

  it('reports a main feed the parser throws on as a failed check', async () => {
    const result = await runOn({
      poller: pollerStub({
        parseAtomXml: () => {
          throw new Error('boom');
        },
      }),
    });

    expect(result.exitCode).toBe(1);
    expect(result.checks).toEqual([
      { name: 'Main Feed', status: 'fail', detail: 'parseAtomXml threw on the main feed: boom' },
    ]);
  });

  it('keeps a transport error reason and judges nothing', async () => {
    const result = await runOn({ transportError: 'no-mail-target' });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('no-mail-target');
    expect(result.checks).toEqual([]);
  });
});
