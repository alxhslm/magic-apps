import { describe, it, expect } from 'vitest';
import vm from 'node:vm';
import {
  OPEN_THREAD_ID_PROBE,
  RESOLVER_THREAD_ID_PROBE,
  THREAD_ID_PRELUDE,
} from '../../../src/lib/thread-url.js';

/**
 * The resolver's page-side walk, run against a fake card.
 *
 * `RESOLVER_THREAD_ID_PROBE` is source text the resolver window evaluates on a calendar-source
 * card, whose address names the source link rather than the thread. It reads an attribute that
 * names the thread, and falls back to a link on the card read as an address. These tests execute it
 * in a page context, which is the only place it ever runs.
 */

/** A card whose elements answer the attributes the probe asks for. */
function fakeCard(options: { attributes?: Array<Record<string, string>>; hrefs?: string[] }) {
  const elements = (options.attributes ?? []).map((attributes) => ({
    getAttribute: (name: string) => attributes[name] ?? null,
  }));
  const links = (options.hrefs ?? []).map((href) => ({ href }));

  return {
    document: {
      querySelectorAll: (selector: string) => {
        if (selector === 'a[href]') return links;
        for (const [index, attributes] of (options.attributes ?? []).entries()) {
          if (selector === `[${Object.keys(attributes)[0]}]`) return [elements[index]];
        }
        return [];
      },
    },
  };
}

function runProbe(card: ReturnType<typeof fakeCard>) {
  const context: Record<string, unknown> = { window: {}, URL, document: card.document };
  vm.createContext(context);
  vm.runInContext(THREAD_ID_PRELUDE, context);
  return vm.runInContext(RESOLVER_THREAD_ID_PROBE, context) as string | null;
}

describe('RESOLVER_THREAD_ID_PROBE', () => {
  it('reads the thread from the attribute the card carries', () => {
    const card = fakeCard({ attributes: [{ 'data-legacy-thread-id': '18fa24b91ac051' }] });
    expect(runProbe(card)).toBe('18fa24b91ac051');
  });

  it('reads a permalink reference from a link on the card', () => {
    // A permalink's `permthid` holds `thread-f:<decimal>`, colon included.
    const card = fakeCard({
      hrefs: [
        'https://mail.google.com/mail/u/0/?view=pt&search=all&permthid=thread-f:1876779786492597973',
      ],
    });
    expect(runProbe(card)).toBe('thread-f:1876779786492597973');
  });

  it('prefers an attribute over a link, and ignores a value that is not an id', () => {
    const card = fakeCard({
      attributes: [{ 'data-legacy-thread-id': '' }, { 'data-message-id': '18fa24b91ac051' }],
      hrefs: ['https://mail.google.com/mail/u/0/#inbox/FMfcgzGxT123456789'],
    });
    expect(runProbe(card)).toBe('18fa24b91ac051');
  });

  it('returns null for a card with nothing to read', () => {
    expect(runProbe(fakeCard({ attributes: [{ 'data-thread-id': 'p2' }] }))).toBeNull();
    expect(runProbe(fakeCard({}))).toBeNull();
  });
});

/** A rendered thread: its heading plus the legacy ids its container carries. */
function fakeThreadPage(options: {
  heading?: Record<string, string>;
  container?: Record<string, string>;
  rows?: Array<{ attributes: Record<string, string>; hasHeading?: boolean }>;
}) {
  const documentElement = {
    getAttribute: () => null,
    parentElement: null,
    querySelector: () => null,
  };
  const container = {
    getAttribute: (name: string) => options.container?.[name] ?? null,
    parentElement: documentElement,
    querySelector: (selector: string) => (selector === 'h2' && options.heading ? heading : null),
  };
  const heading = {
    getAttribute: (name: string) => options.heading?.[name] ?? null,
    parentElement: options.container ? container : documentElement,
    querySelector: () => null,
  };
  const rows = (options.rows ?? []).map((row) => ({
    getAttribute: (name: string) => row.attributes[name] ?? null,
    parentElement: documentElement,
    querySelector: (selector: string) => (selector === 'h2' && row.hasHeading ? heading : null),
  }));
  const document = {
    documentElement,
    querySelector: (selector: string) =>
      selector === 'h2[data-thread-perm-id]' && options.heading ? heading : null,
    querySelectorAll: () => rows,
  };
  return { document };
}

function runOpenProbe(page: ReturnType<typeof fakeThreadPage>): string[] {
  const context: Record<string, unknown> = { document: page.document };
  vm.createContext(context);
  return vm.runInContext(OPEN_THREAD_ID_PROBE, context) as string[];
}

describe('OPEN_THREAD_ID_PROBE', () => {
  it('reads the heading permalink and the legacy ids on its ancestors', () => {
    const page = fakeThreadPage({
      heading: { 'data-thread-perm-id': 'thread-f:1873497444986126337' },
      container: {
        'data-legacy-thread-id': '1a00000000000001',
        'data-legacy-message-id': '1a00000000000002',
      },
    });

    expect(runOpenProbe(page)).toEqual([
      'thread-f:1873497444986126337',
      '1a00000000000001',
      '1a00000000000002',
    ]);
  });

  it('falls back to a legacy container that holds the heading', () => {
    const page = fakeThreadPage({
      container: { 'data-legacy-thread-id': '1a00000000000001' },
      rows: [{ attributes: { 'data-legacy-thread-id': '1a00000000000001' }, hasHeading: true }],
    });

    expect(runOpenProbe(page)).toEqual(['1a00000000000001']);
  });

  it('ignores inbox rows, which carry legacy ids but no thread heading', () => {
    const page = fakeThreadPage({
      rows: [{ attributes: { 'data-legacy-thread-id': '1a00000000000001' } }],
    });

    expect(runOpenProbe(page)).toEqual([]);
  });
});
