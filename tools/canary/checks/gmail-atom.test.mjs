import vm from 'node:vm';
import { existsSync } from 'node:fs';
import { URL, fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ATOM_FEED_PATH,
  ATOM_PAGE_HOST,
  buildFetchExpression,
  createAtomTransport,
  loadAtomPoller,
  runAtomCanary,
} from './gmail-atom.mjs';

/**
 * The parser the canary is checking is Magimail's build, which a test run does not have. What
 * these tests exercise is the canary's own side of the contract, so the poller is a stand-in with
 * the same shape, handed the parse result it should return.
 */
const toGmailUrlId = (messageId) =>
  /^\d{17,}$/.test(messageId) ? BigInt(messageId).toString(16) : messageId;

const messageArrivedAt = (message) => {
  for (const raw of [message.issued, message.modified]) {
    if (!raw) continue;
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return null;
};

const pollerFor = (parsed) => ({
  parseAtomXml: () => parsed,
  toGmailUrlId,
  messageArrivedAt,
});

const SECRET_ID = '1873497444986126337';

/** A feed entry carrying a sender, subject and snippet, so a leak into output would be visible. */
const entry = (overrides = {}) => ({
  id: SECRET_ID,
  threadId: toGmailUrlId(SECRET_ID),
  from: 'Secret Sender <sender@example.com>',
  subject: 'Secret Subject',
  snippet: 'Secret snippet',
  link: `https://mail.google.com/mail?account_id=1&message_id=${SECRET_ID}&view=conv&ext=1`,
  issued: '2026-01-05T09:00:00Z',
  modified: '2026-01-05T09:00:01Z',
  ...overrides,
});

const fullFeed = (entries = [entry()]) => ({
  fullCount: entries.length,
  entries,
  feedModified: '2026-01-05T09:00:00Z',
});

function collector() {
  const lines = [];
  const push = (...args) =>
    lines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  return { lines, log: push, logError: push };
}

/** Runs the check over a canned answer from the transport. */
async function runOn(fetchResult, { parsed = fullFeed(), poller } = {}) {
  const output = collector();
  const result = await runAtomCanary({
    transport: async () => fetchResult,
    poller: poller ?? pollerFor(parsed),
    log: output.log,
    logError: output.logError,
  });
  return { ...result, output: output.lines.join('\n') };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the canary request', () => {
  it('asks the mail page for the feed path, with the page cookies and no cache', async () => {
    const sent = {};
    const window = {
      fetch: async (url, init) => {
        sent.url = url;
        sent.init = init;
        return { ok: true, status: 200, text: async () => 'FEED' };
      },
    };

    const answer = await vm.runInNewContext(buildFetchExpression(), { window });

    // A relative path keeps the request same-origin, which is the only way Google answers it.
    expect(sent.url).toBe(ATOM_FEED_PATH);
    expect(ATOM_FEED_PATH).toBe('/mail/feed/atom');
    expect(sent.init.method).toBe('GET');
    expect(sent.init.cache).toBe('no-store');
    expect(sent.init.credentials).toBe('include');
    expect(answer).toEqual({ ok: true, status: 200, text: 'FEED' });
  });

  it('reports a page fetch that throws as an answer with no status', async () => {
    const window = {
      fetch: async () => {
        throw new Error('CORS blocked');
      },
    };

    const answer = await vm.runInNewContext(buildFetchExpression(), { window });

    expect(answer).toEqual({ ok: false, status: 0, error: 'Error: CORS blocked' });
  });
});

/** A page connection good enough for the one evaluation the Atom transport makes. */
class FakeSocket {
  constructor(url) {
    this.url = url;
    this.listeners = new Map();
    this.closed = false;
    this.expressions = [];
    FakeSocket.last = this;
    Promise.resolve().then(() => this.onopen?.());
  }

  addEventListener(type, fn) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }

  removeEventListener(type, fn) {
    this.listeners.set(
      type,
      (this.listeners.get(type) ?? []).filter((listener) => listener !== fn),
    );
  }

  emit(type, event) {
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }

  send(data) {
    const { id, params } = JSON.parse(data);
    this.expressions.push(params.expression);
    const value = { ok: true, status: 200, text: '<feed><fullcount>1</fullcount></feed>' };
    Promise.resolve().then(() =>
      this.emit('message', { data: JSON.stringify({ id, result: { result: { value } } }) }),
    );
  }

  close() {
    this.closed = true;
  }
}

const mailTarget = {
  type: 'page',
  title: 'Inbox test.account@example.com - Gmail',
  url: 'https://mail.google.com/mail/u/0/#inbox',
  webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/mail-1',
};

const calendarTarget = {
  type: 'page',
  title: 'Calendar',
  url: 'https://calendar.google.com/calendar/u/0/r',
  webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/cal-1',
};

describe('a CDP transport', () => {
  it('attaches to the mail page rather than a calendar page and asks it for the feed', async () => {
    vi.stubGlobal('fetch', async () => ({ json: async () => [calendarTarget, mailTarget] }));
    vi.stubGlobal('WebSocket', FakeSocket);
    const output = collector();

    const result = await createAtomTransport({ port: '9222' })({ ...output });

    expect(result.ok).toBe(true);
    expect(FakeSocket.last.url).toBe(mailTarget.webSocketDebuggerUrl);
    expect(FakeSocket.last.expressions).toHaveLength(1);
    expect(FakeSocket.last.expressions[0]).toContain(ATOM_FEED_PATH);
    expect(FakeSocket.last.closed).toBe(true);
    expect(output.lines).toContain(`✓ Attached to page at ${ATOM_PAGE_HOST}`);
    expect(output.lines.join('\n')).not.toContain('test.account@example.com');
  });

  it('refuses to run with no mail page open, naming what it did find by host', async () => {
    vi.stubGlobal('fetch', async () => ({
      json: async () => [
        calendarTarget,
        {
          type: 'page',
          title: 'Sign in - Google Accounts',
          url: 'https://accounts.google.com/v3/signin',
        },
      ],
    }));
    const output = collector();

    const result = await createAtomTransport({ endpoint: 'http://127.0.0.1:9222' })({
      ...output,
    });

    expect(result.transportError).toBe('no-mail-target');
    expect(output.lines.join('\n')).toContain('✗ No active mail.google.com target found on');
    expect(output.lines.join('\n')).toContain('[page] calendar.google.com');
    expect(output.lines.join('\n')).toContain('[page] accounts.google.com');
    expect(output.lines.join('\n')).not.toContain('Sign in - Google Accounts');
  });

  it('reports a mail page Google sent to sign in as an expired session', async () => {
    vi.stubGlobal('fetch', async () => ({
      json: async () => [
        {
          type: 'page',
          title: 'Sign in - Google Accounts',
          url: 'https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Fmail.google.com%2Fmail%2Fu%2F0%2F',
        },
      ],
    }));
    const output = collector();

    const result = await createAtomTransport({ port: '9222' })({ ...output });

    expect(result).toEqual({ ok: false, status: 0, transportError: 'auth-expired' });
    expect(output.lines.join('\n')).toContain('Google sent it to sign in');
    expect(output.lines.join('\n')).not.toContain('no-mail-target');
  });

  it('defaults to the local browser debug port rather than a port an app listens on', async () => {
    vi.stubGlobal('fetch', async () => ({ json: async () => [mailTarget] }));
    vi.stubGlobal('WebSocket', FakeSocket);
    const output = collector();

    await createAtomTransport({})({ ...output });

    expect(output.lines.join('\n')).toContain('✓ Attached to page at mail.google.com');
    expect(output.lines.join('\n')).toContain('9222');
  });

  it('reports an endpoint that does not answer as unreachable, with the driver’s help', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new Error('ECONNREFUSED');
    });
    const output = collector();

    const result = await createAtomTransport({
      port: '9333',
      unreachableHelp: ['  Start the canary browser:'],
    })({ ...output });

    expect(result).toEqual({ ok: false, status: 0, transportError: 'cdp-unreachable' });
    expect(output.lines).toContain('  Start the canary browser:');
    expect(output.lines[0]).toBe('Connecting to CDP on 127.0.0.1:9333...');
  });

  it('reports a socket that will not open as a CDP failure rather than a broken feed', async () => {
    vi.stubGlobal('fetch', async () => ({ json: async () => [mailTarget] }));
    class RefusingSocket {
      constructor() {
        Promise.resolve().then(() => this.onerror?.());
      }

      close() {}
    }
    vi.stubGlobal('WebSocket', RefusingSocket);
    const output = collector();

    const result = await createAtomTransport({ port: '9222' })({ ...output });

    expect(result).toEqual({ ok: false, status: 0, transportError: 'cdp-socket' });
    expect(output.lines.join('\n')).toContain('Cannot open the CDP socket on 127.0.0.1:9222');
  });
});

describe('evaluating an answer', () => {
  it('passes a feed that satisfies every check and prints none of its content', async () => {
    const result = await runOn({ ok: true, status: 200, text: '<feed/>' });

    expect(result.exitCode).toBe(0);
    expect(result.reason).toBe('passed');
    expect(result.checks.map((check) => check.name)).toEqual([
      'Production Parser',
      'Full Count',
      'Feed Modified',
      'Entries',
      'Message ID',
      'Thread ID Mapping',
      'Entry Fields',
    ]);
    expect(result.checks.every((check) => check.status === 'pass')).toBe(true);
    expect(result.output).toContain('CANARY PASSED');
    expect(result.output).not.toContain('Secret Subject');
    expect(result.output).not.toContain('Secret snippet');
    expect(result.output).not.toContain('sender@example.com');
    expect(result.output).not.toContain(SECRET_ID);
  });

  it('passes an empty inbox with the entry checks skipped', async () => {
    const result = await runOn(
      { ok: true, status: 200, text: '<feed/>' },
      { parsed: { fullCount: 0, entries: [], feedModified: '2026-01-05T09:00:00Z' } },
    );

    expect(result.exitCode).toBe(0);
    expect(result.reason).toBe('passed');
    const skipped = result.checks.filter((check) => check.status === 'skip').map((c) => c.name);
    expect(skipped).toEqual(['Entries', 'Message ID', 'Thread ID Mapping', 'Entry Fields']);
    expect(result.output).toContain('fullcount is a non-negative whole number (0)');
  });

  it('fails a body with no fullcount that is not an HTML page', async () => {
    const result = await runOn(
      { ok: true, status: 200, text: '<feed><entry/></feed>' },
      { parsed: { fullCount: null, entries: [] } },
    );

    expect(result.exitCode).toBe(1);
    expect(result.reason).toBe('failed');
    expect(result.checks.find((check) => check.name === 'Full Count').status).toBe('fail');
    expect(result.output).toContain('CANARY FAILED');
  });

  it('skips the root modified check when the feed carries none', async () => {
    const result = await runOn(
      { ok: true, status: 200, text: '<feed/>' },
      { parsed: { fullCount: 1, entries: [entry()] } },
    );

    expect(result.exitCode).toBe(0);
    expect(result.checks.find((check) => check.name === 'Feed Modified').status).toBe('skip');
  });

  it('fails an entry whose thread id is not the Gmail URL form of its id', async () => {
    const result = await runOn(
      { ok: true, status: 200, text: '<feed/>' },
      { parsed: fullFeed([entry({ threadId: SECRET_ID })]) },
    );

    expect(result.exitCode).toBe(1);
    expect(result.checks.find((check) => check.name === 'Thread ID Mapping').status).toBe('fail');
  });

  it('fails an entry whose link names a different message than the id it parsed to', async () => {
    const result = await runOn(
      { ok: true, status: 200, text: '<feed/>' },
      {
        parsed: fullFeed([
          entry({
            link: 'https://mail.google.com/mail?message_id=1000000000000000001&view=conv',
          }),
        ]),
      },
    );

    expect(result.exitCode).toBe(1);
    expect(result.checks.find((check) => check.name === 'Thread ID Mapping').status).toBe('fail');
  });

  it('fails an entry with no message id', async () => {
    const result = await runOn(
      { ok: true, status: 200, text: '<feed/>' },
      { parsed: fullFeed([entry({ id: '', threadId: '' })]) },
    );

    expect(result.exitCode).toBe(1);
    expect(result.checks.find((check) => check.name === 'Message ID').status).toBe('fail');
  });

  it('fails an entry whose link or arrival time is not what the app reads', async () => {
    const result = await runOn(
      { ok: true, status: 200, text: '<feed/>' },
      {
        parsed: fullFeed([
          entry({
            link: 'https://evil.example.com/mail?message_id=' + SECRET_ID,
            issued: '',
            modified: '',
          }),
        ]),
      },
    );

    expect(result.exitCode).toBe(1);
    const fields = result.checks.find((check) => check.name === 'Entry Fields');
    expect(fields.status).toBe('fail');
    expect(fields.detail).toContain('link');
    expect(fields.detail).toContain('issued/modified timestamp');
    // The detail names the fields that moved, never their values.
    expect(result.output).not.toContain('evil.example.com');
    expect(result.output).not.toContain(SECRET_ID);
  });

  it('reports a parser that throws as a failed check', async () => {
    const result = await runOn(
      { ok: true, status: 200, text: '<feed/>' },
      {
        poller: {
          ...pollerFor(fullFeed()),
          parseAtomXml: () => {
            throw new Error('boom');
          },
        },
      },
    );

    expect(result.exitCode).toBe(1);
    expect(result.checks).toEqual([
      { name: 'Production Parser', status: 'fail', detail: 'parseAtomXml threw: boom' },
    ]);
  });

  it('reports a 401 as an expired session and exits 2', async () => {
    const result = await runOn({ ok: false, status: 401, text: '' });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('auth-expired');
    expect(result.output).toContain('[AUTH EXPIRED]');
  });

  it('reports a sign-in page as an expired session and exits 2', async () => {
    const result = await runOn({
      ok: true,
      status: 200,
      text: '<html><body><form action="https://accounts.google.com/ServiceLogin"></form></body></html>',
    });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('auth-expired');
  });

  it('reports an HTML page with no feed in it as an expired session and exits 2', async () => {
    const result = await runOn(
      { ok: true, status: 200, text: '<!DOCTYPE html><html><body>Sign in</body></html>' },
      { parsed: { fullCount: null, entries: [] } },
    );

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('auth-expired');
  });

  it('reports another non-OK status as an HTTP error and exits 1', async () => {
    const result = await runOn({ ok: false, status: 500, text: '' });

    expect(result.exitCode).toBe(1);
    expect(result.reason).toBe('http-error');
    expect(result.output).toContain('[HTTP ERROR] Fetch returned HTTP 500');
  });

  it('keeps a transport error reason and exits 2 without running a check', async () => {
    const result = await runOn({ ok: false, status: 0, transportError: 'no-mail-target' });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('no-mail-target');
    expect(result.checks).toEqual([]);
  });
});

const atomPollerBuild = fileURLToPath(
  new URL('../../../apps/magimail/dist/main/owners/mailbox/atom-poller.js', import.meta.url),
);

describe.skipIf(!existsSync(atomPollerBuild))('loading Magimail’s built poller', () => {
  it('loads the built poller through the Electron stub', () => {
    const poller = loadAtomPoller();

    expect(typeof poller.parseAtomXml).toBe('function');
    expect(typeof poller.toGmailUrlId).toBe('function');
  });
});
