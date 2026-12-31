import { describe, it, expect } from 'vitest';
import vm from 'node:vm';
import { THREAD_ID_PRELUDE } from '../../src/lib/thread-url.js';

/**
 * The page-side copy of the id rule, run the way the resolver page runs it.
 *
 * `THREAD_ID_PRELUDE` is source text serialised into a hidden window, so the parser here is
 * the only check that it stays parseable and agrees with the module it was built from.
 */
function pageContext() {
  const context: Record<string, unknown> = { window: {}, URL };
  vm.createContext(context);
  vm.runInContext(THREAD_ID_PRELUDE, context);
  return (source: string) => vm.runInContext(source, context);
}

describe('THREAD_ID_PRELUDE', () => {
  it('parses in a page context and survives being run twice', () => {
    const context: Record<string, unknown> = { window: {}, URL };
    vm.createContext(context);
    expect(() => vm.runInContext(THREAD_ID_PRELUDE, context)).not.toThrow();
    // Every script in a page shares one context, so a second run must redeclare harmlessly.
    expect(() => vm.runInContext(THREAD_ID_PRELUDE, context)).not.toThrow();
  });

  it('reads a permalink reference out of a print link, colon and all', () => {
    const run = pageContext();
    // The resolver reads links off the card. A permalink's `permthid` holds `thread-f:<id>`,
    // which a `[a-zA-Z0-9_-]` character class cannot match.
    const href =
      'https://mail.google.com/mail/u/0/?view=pt&search=all&permthid=thread-f:1876779786492597973';
    expect(run(`threadIdFromUrl(${JSON.stringify(href)})`)).toBe('thread-f:1876779786492597973');
  });

  it('tests against the pattern the module defines, not a copy of it', () => {
    const run = pageContext();
    // A bare reference is the one shape where the pattern decides the answer: every other
    // branch either takes the parameter on length or splits the hash. If the prelude carried
    // its own copy of the pattern, changing `REFERENCE` would leave this passing.
    expect(
      run(`threadIdFromUrl(${JSON.stringify('https://mail.google.com/mail/u/0/#thread-f:187')})`),
    ).toBe('thread-f:187');
  });

  it('reads an id out of a route, and refuses a list', () => {
    const run = pageContext();
    const id = (url: string) => run(`threadIdFromUrl(${JSON.stringify(url)})`);

    expect(id('https://mail.google.com/mail/u/0/#inbox/thread-f:1876779786492597973')).toBe(
      'thread-f:1876779786492597973',
    );
    expect(id('https://mail.google.com/mail/u/0/#inbox/18fa24b91ac051')).toBe('18fa24b91ac051');
    expect(id('https://mail.google.com/mail/u/0/#inbox/p2')).toBeNull();
    expect(run('isThreadId("p2")')).toBe(false);
    expect(run('isThreadId("thread-f:1876779786492597973")')).toBe(true);
  });
});
