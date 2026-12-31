import { describe, expect, it, vi, afterEach } from 'vitest';
import Module, { createRequire } from 'node:module';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { URL, fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  ArgumentError,
  DISCOVERY_EXPRESSION,
  buildCanaryBody,
  buildFetchExpression,
  buildPageFetchExpression,
  createCdpTransport,
  createPageSession,
  loadCalendarDecoder,
  pageResponse,
  parseArgs,
  parsePort,
  parsePositiveInt,
  rangeOfDays,
  rewriteWebSocketUrl,
  runWireCanary,
  withElectronStubbed,
} from './calendar-sync.mjs';

/**
 * The decoder the canary is checking is Magical's build, which a test run does not have. What
 * these tests exercise is the canary's own side of the contract, so the decoder is a small stand
 * in with the same shape.
 */
const IDX = {
  id: 0,
  status: 1,
  summary: 5,
  recurrence: 12,
  seriesId: 13,
  attendees: 20,
  reminders: 33,
  start: 35,
  end: 36,
  meetUrl: 45,
  seriesAnchor: 55,
  conference: 57,
  eventType: 82,
};

const decoder = {
  IDX,
  stripXssiGuard: (text) => text.replace(/^\)\]\}'\n\n?/, ''),
  parseTimestampTuple: (entry) =>
    Array.isArray(entry) && typeof entry[0] === 'number' ? { date: new Date(entry[0]) } : null,
  isUnauthenticatedResponse: (parsed) =>
    Array.isArray(parsed) && Array.isArray(parsed[0]) && parsed[0][0] === 'er',
  parsePrefetchEventRangeResponse: () => ({ events: [{}, {}], calendars: [{}] }),
};

const MS_PER_DAY = 86_400_000;
const epochDay = (date) =>
  Math.floor(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) / MS_PER_DAY);

const wire = (payload) => `)]}'\n\n${JSON.stringify(payload)}`;

/** A live event tuple carrying a title, a guest and a meeting link, so a leak would be visible. */
const liveTuple = () => {
  const tuple = new Array(85).fill(null);
  tuple[IDX.id] = 'evt-1';
  tuple[IDX.status] = 0;
  tuple[IDX.summary] = 'Secret Title';
  tuple[IDX.attendees] = [['Secret Guest', 'guest@example.com']];
  tuple[IDX.start] = [Date.UTC(2026, 0, 5, 9)];
  tuple[IDX.end] = [Date.UTC(2026, 0, 5, 10)];
  tuple[IDX.meetUrl] = 'https://meet.google.com/secret-code';
  return tuple;
};

const feedPayload = (tuples) => [
  ['prefetcheventrangeaction.perr', 0, ['sync-token', [['primary', tuples]]]],
];

function collector() {
  const lines = [];
  const push = (...args) =>
    lines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  return { lines, log: push, logError: push };
}

/** Runs the canary over a canned endpoint answer. */
async function runOn(fetchResult, options = {}) {
  const output = collector();
  const result = await runWireCanary({
    transport: async () => fetchResult,
    decoder,
    ...options,
    log: output.log,
    logError: output.logError,
  });
  return { ...result, output: output.lines.join('\n') };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the canary request', () => {
  it('asks for the range in epoch days, bounded by today and the range length', () => {
    const now = new Date('2026-01-05T12:34:56Z');
    const payload = JSON.parse(
      decodeURIComponent(buildCanaryBody(['primary'], 7, now).replace('f.req=', '')),
    );

    expect(payload[0][0]).toEqual(['primary']);
    expect(payload[0][1]).toEqual([null, null, epochDay(now), epochDay(now) + 7]);
  });

  it('pins the client label, so a newly enforced parameter reads as a failing check', () => {
    const payload = JSON.parse(
      decodeURIComponent(buildCanaryBody(['primary'], 14, new Date()).replace('f.req=', '')),
    );

    expect(payload[0][2][2]).toBe('1017.0.0');
  });

  it('sends the same body from the page as from a Node driver', async () => {
    const body = buildCanaryBody(['a@b.com', 'c@d.com'], 7, new Date());
    const sent = {};
    const window = {
      fetch: async (url, init) => {
        sent.url = url;
        sent.init = init;
        return { ok: true, status: 200, text: async () => 'BODY' };
      },
    };

    const answer = await vm.runInNewContext(
      buildFetchExpression({
        calendarIds: ['a@b.com', 'c@d.com'],
        accountIndex: '3',
        rangeDays: 7,
      }),
      { window },
    );

    expect(sent.url).toBe('/calendar/u/3/sync.prefetcheventrange');
    expect(sent.init.method).toBe('POST');
    expect(sent.init.cache).toBe('no-store');
    expect(sent.init.headers['X-Is-Xhr-Request']).toBe('1');

    // The day bounds are read off each realm's own clock, so only the span and the
    // rest of the payload are compared; the span is what the range argument sets.
    const pageBody = JSON.parse(decodeURIComponent(sent.init.body.replace('f.req=', '')));
    const nodeBody = JSON.parse(decodeURIComponent(body.replace('f.req=', '')));
    const shape = (payload) => {
      const [calendars, [a, b, start, end], ...rest] = payload[0];
      return { calendars, a, b, span: end - start, rest };
    };

    expect(shape(pageBody)).toEqual(shape(nodeBody));
    expect(shape(pageBody).span).toBe(7);
    expect(answer).toEqual({ ok: true, status: 200, text: 'BODY' });
  });
});

/** A page connection good enough for the two evaluations the CDP driver makes. */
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
    const value =
      params.expression === DISCOVERY_EXPRESSION
        ? (FakeSocket.discovery ?? {
            calendarCount: 2,
            ids: ['a@b.com', 'c@d.com'],
            accountIndex: '3',
          })
        : { ok: true, status: 200, text: wire(feedPayload([liveTuple()])) };
    Promise.resolve().then(() =>
      this.emit('message', { data: JSON.stringify({ id, result: { result: { value } } }) }),
    );
  }

  close() {
    this.closed = true;
  }
}

const calendarTarget = {
  type: 'page',
  title: 'Test Calendar',
  url: 'https://calendar.google.com/calendar/u/3/r',
  webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/1',
};

describe('the window the feed is asked for', () => {
  it('runs from today’s UTC midnight for the range length', () => {
    const range = rangeOfDays(7, new Date('2026-01-05T23:30:00Z'));

    expect(range.start.toISOString()).toBe('2026-01-05T00:00:00.000Z');
    expect(range.end.toISOString()).toBe('2026-01-12T00:00:00.000Z');
  });
});

/** A page socket that answers one CDP call of each kind the checks make. */
class SessionSocket {
  constructor(url) {
    SessionSocket.opened.push(url);
    this.listeners = new Map();
    this.calls = [];
    this.closed = false;
    SessionSocket.last = this;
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
    const { id, method, params } = JSON.parse(data);
    this.calls.push({ method, params });
    const result =
      method === 'Storage.getCookies'
        ? { cookies: [{ name: 'SID', value: 'not-this-one' }] }
        : { result: { value: { ok: true, status: 200, text: 'ANSWER', headers: {} } } };
    Promise.resolve().then(() => this.emit('message', { data: JSON.stringify({ id, result }) }));
  }

  close() {
    this.closed = true;
  }
}
SessionSocket.opened = [];

describe('a page session', () => {
  it('attaches once and keeps the socket for every call the check makes', async () => {
    SessionSocket.opened = [];
    vi.stubGlobal('fetch', async () => ({ json: async () => [calendarTarget] }));
    vi.stubGlobal('WebSocket', SessionSocket);
    const output = collector();

    const session = createPageSession({
      pageHost: 'calendar.google.com',
      noTargetReason: 'no-calendar-target',
    });
    const first = await session.fetch({ url: '/one', log: output.log, logError: output.logError });
    const second = await session.fetch({ url: '/two', log: output.log, logError: output.logError });
    const cookies = await session.send('Storage.getCookies', {});
    session.close();

    expect(SessionSocket.opened).toHaveLength(1);
    expect(first).toEqual({ ok: true, status: 200, text: 'ANSWER', headers: {} });
    expect(second.ok).toBe(true);
    expect(cookies.result.cookies).toHaveLength(1);
    expect(SessionSocket.last.calls.map((call) => call.method)).toEqual([
      'Runtime.evaluate',
      'Runtime.evaluate',
      'Storage.getCookies',
    ]);
    expect(output.lines.filter((line) => line.startsWith('✓ Attached'))).toHaveLength(1);
    expect(SessionSocket.last.closed).toBe(true);
  });

  it('reports a page that is not open as the reason the driver gives it', async () => {
    vi.stubGlobal('fetch', async () => ({ json: async () => [] }));
    vi.stubGlobal('WebSocket', SessionSocket);
    const output = collector();

    const session = createPageSession({
      pageHost: 'calendar.google.com',
      noTargetReason: 'no-calendar-target',
    });
    const result = await session.fetch({ url: '/one', log: output.log, logError: output.logError });

    expect(result).toEqual({ ok: false, status: 0, transportError: 'no-calendar-target' });
  });
});

describe('a request made inside the page', () => {
  it('carries the page’s cookies and answers with the status, the body and two headers', async () => {
    const sent = {};
    const window = {
      fetch: async (url, init) => {
        sent.url = url;
        sent.init = init;
        return {
          ok: true,
          status: 200,
          text: async () => 'BODY',
          headers: { get: (name) => (name === 'content-type' ? 'application/json' : null) },
        };
      },
    };

    const answer = await vm.runInNewContext(
      buildPageFetchExpression({
        url: 'https://example.test/rpc',
        method: 'POST',
        headers: { 'X-Is-Xhr-Request': '1' },
        body: 'f.req=%5B%5D',
      }),
      { window },
    );

    expect(sent.url).toBe('https://example.test/rpc');
    expect(sent.init.method).toBe('POST');
    expect(sent.init.credentials).toBe('include');
    expect(sent.init.cache).toBe('no-store');
    expect(sent.init.headers).toEqual({ 'X-Is-Xhr-Request': '1' });
    expect(sent.init.body).toBe('f.req=%5B%5D');
    expect(answer).toEqual({
      ok: true,
      status: 200,
      text: 'BODY',
      headers: { 'content-type': 'application/json', 'retry-after': null },
    });
  });

  it('reports a page fetch that throws as an answer that never got a status', async () => {
    const window = {
      fetch: async () => {
        throw new Error('CORS blocked');
      },
    };

    const answer = await vm.runInNewContext(buildPageFetchExpression({ url: '/rpc' }), {
      window,
    });

    expect(answer).toEqual({ ok: false, status: 0, error: 'Error: CORS blocked' });
  });
});

describe('a response built from what the page answered', () => {
  it('carries the status, the body and the two headers the app reads', async () => {
    const response = pageResponse({
      status: 429,
      text: 'BODY',
      headers: { 'content-type': 'text/html', 'retry-after': '120' },
    });

    expect(response.status).toBe(429);
    expect(response.ok).toBe(false);
    expect(response.headers.get('content-type')).toBe('text/html');
    expect(response.headers.get('retry-after')).toBe('120');
    expect(await response.text()).toBe('BODY');
  });

  it('leaves out the headers the page did not send', () => {
    const response = pageResponse({ status: 200, text: '', headers: {} });

    expect(response.headers.get('content-type')).toBeNull();
    expect(response.headers.get('retry-after')).toBeNull();
  });
});

describe('reading a driver command line', () => {
  const flags = {
    port: { key: 'port', read: parsePort },
    target: { key: 'targetMatch' },
    range: { key: 'rangeDays', read: parsePositiveInt },
  };

  it('reads each flag into the option its driver named, in the types the driver asked for', () => {
    expect(parseArgs(['--port', '9322', '--target', 'canary', '--range', '7'], flags)).toEqual({
      help: false,
      port: '9322',
      targetMatch: 'canary',
      rangeDays: 7,
    });
  });

  it('leaves a flag that was not given out, so the driver keeps its own default', () => {
    expect(parseArgs([], flags)).toEqual({ help: false });
  });

  it.each([
    [['--help'], { help: true }],
    [['-h'], { help: true }],
  ])('reads %j as a request for help', (argv, expected) => {
    expect(parseArgs(argv, flags)).toEqual(expected);
  });

  it.each([
    [['--nope'], /Unknown argument: --nope/],
    [['nope'], /Unknown argument: nope/],
    [['--port'], /--port needs a value/],
    [['--target'], /--target needs a value/],
    [['--target', '--range', '7'], /--target needs a value/],
    [['--range', '7days'], /--range needs a positive whole number: 7days/],
    [['--range', '0'], /--range needs a positive whole number: 0/],
    [['--port', '9223x'], /--port needs a port number between 1 and 65535: 9223x/],
    [['--port', '70000'], /--port needs a port number between 1 and 65535: 70000/],
  ])('refuses what it would have to guess at: %j', (argv, message) => {
    expect(() => parseArgs(argv, flags)).toThrow(ArgumentError);
    expect(() => parseArgs(argv, flags)).toThrow(message);
  });

  it('reads a switch as set without eating the argument after it', () => {
    const switches = { ...flags, colour: { key: 'colour', takesValue: false } };

    expect(parseArgs(['--colour', '--range', '7'], switches)).toEqual({
      help: false,
      colour: true,
      rangeDays: 7,
    });
  });
});

describe('a websocket URL reported by a browser', () => {
  it('opens the socket on the endpoint that answered, not the host the browser named', () => {
    expect(
      rewriteWebSocketUrl(
        'ws://canary-chromium.invalid:9222/devtools/page/stub-1?x=1',
        'http://127.0.0.1:9222',
      ),
    ).toBe('ws://127.0.0.1:9222/devtools/page/stub-1?x=1');
  });

  it('reports the same URL when the host already matches the endpoint', () => {
    expect(
      rewriteWebSocketUrl('ws://127.0.0.1:9222/devtools/page/1', 'http://127.0.0.1:9222'),
    ).toBe('ws://127.0.0.1:9222/devtools/page/1');
  });

  it('switches to wss when the endpoint is https', () => {
    expect(
      rewriteWebSocketUrl('ws://127.0.0.1:9222/devtools/page/1', 'https://127.0.0.1:9222'),
    ).toBe('wss://127.0.0.1:9222/devtools/page/1');
  });

  it('leaves a URL it cannot parse alone', () => {
    expect(rewriteWebSocketUrl('not a url', 'http://127.0.0.1:9222')).toBe('not a url');
  });
});

describe('a CDP transport', () => {
  it('explains itself and reports no answer when the endpoint is unreachable', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new Error('ECONNREFUSED');
    });
    const output = collector();

    const result = await createCdpTransport({ port: '9333' })({ ...output });

    expect(result).toEqual({ ok: false, status: 0, transportError: 'cdp-unreachable' });
    expect(output.lines[0]).toBe('Connecting to CDP on 127.0.0.1:9333...');
    expect(output.lines.join('\n')).toContain('Cannot connect to CDP on 127.0.0.1:9333');
  });

  it('prints the help its driver supplied when the endpoint does not answer', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new Error('ECONNREFUSED');
    });
    const output = collector();

    await createCdpTransport({
      port: '9333',
      unreachableHelp: ['  Start the canary browser:'],
    })({ ...output });

    expect(output.lines).toContain('  Start the canary browser:');
    expect(output.lines.join('\n')).not.toContain('Magical');
  });

  it('reaches any CDP endpoint it is given, not only a local port', async () => {
    const requested = [];
    vi.stubGlobal('fetch', async (url) => {
      requested.push(url);
      return { json: async () => [calendarTarget] };
    });
    vi.stubGlobal('WebSocket', FakeSocket);
    const output = collector();

    const result = await createCdpTransport({
      endpoint: 'http://chromium:3000',
      targetMatch: 'test',
    })({ ...output });

    expect(requested).toEqual(['http://chromium:3000/json/list']);
    expect(output.lines[0]).toBe('Connecting to CDP on chromium:3000...');
    expect(result.ok).toBe(true);
  });

  it('opens the socket on the endpoint it listed from, whatever host the browser reported', async () => {
    vi.stubGlobal('fetch', async () => ({ json: async () => [calendarTarget] }));
    vi.stubGlobal('WebSocket', FakeSocket);
    const output = collector();

    await createCdpTransport({ endpoint: 'http://127.0.0.1:9999' })({ ...output });

    expect(FakeSocket.last.url).toBe('ws://127.0.0.1:9999/devtools/page/1');
  });

  it('refuses to run against a page that is not a calendar, naming what it did find', async () => {
    vi.stubGlobal('fetch', async () => ({
      json: async () => [
        {
          type: 'page',
          title: 'Gmail test.account@example.com',
          url: 'https://mail.google.com/mail/u/0/',
        },
        calendarTarget,
      ],
    }));
    const output = collector();

    // `--target` names the account by its title, so a non-matching title is not eligible.
    const result = await createCdpTransport({ targetMatch: 'someone-else' })({ ...output });

    expect(result.transportError).toBe('no-calendar-target');
    expect(output.lines.join('\n')).toContain(
      '✗ No active calendar.google.com target found on port 9222',
    );
    expect(output.lines.join('\n')).toContain('[page] mail.google.com');
    expect(output.lines.join('\n')).not.toContain('test.account@example.com');
  });

  it('reports a calendar page Google sent to sign in as an expired session, not a broken feed', async () => {
    vi.stubGlobal('fetch', async () => ({
      json: async () => [
        {
          type: 'page',
          title: 'Sign in - test.account@example.com - Google Accounts',
          url: 'https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Fcalendar.google.com%2Fcalendar%2Fr',
        },
      ],
    }));
    const output = collector();

    const result = await createCdpTransport({})({ ...output });

    expect(result).toEqual({ ok: false, status: 0, transportError: 'auth-expired' });
    expect(output.lines.join('\n')).toContain('Google sent it to sign in');
    expect(output.lines.join('\n')).toContain('[page] accounts.google.com');
    expect(output.lines.join('\n')).not.toContain('test.account@example.com');
    expect(output.lines.join('\n')).not.toContain('no-calendar-target');
  });

  it('attaches to the calendar page when a sign-in page naming it is also open', async () => {
    vi.stubGlobal('fetch', async () => ({
      json: async () => [
        {
          type: 'page',
          title: 'Sign in - Google Accounts',
          url: 'https://accounts.google.com/ServiceLogin?continue=https://calendar.google.com/calendar/r',
        },
        calendarTarget,
      ],
    }));
    vi.stubGlobal('WebSocket', FakeSocket);
    const output = collector();

    const result = await createCdpTransport({})({ ...output });

    expect(result.ok).toBe(true);
    expect(FakeSocket.last.url).toBe(calendarTarget.webSocketDebuggerUrl);
    expect(output.lines).toContain('✓ Attached to page at calendar.google.com');
  });

  it('reports a socket that will not open as a CDP failure rather than a broken feed', async () => {
    vi.stubGlobal('fetch', async () => ({ json: async () => [calendarTarget] }));
    class RefusingSocket {
      constructor() {
        Promise.resolve().then(() => this.onerror?.());
      }

      close() {}
    }
    vi.stubGlobal('WebSocket', RefusingSocket);
    const output = collector();

    const result = await createCdpTransport({})({ ...output });

    expect(result).toEqual({ ok: false, status: 0, transportError: 'cdp-socket' });
    expect(output.lines.join('\n')).toContain('Cannot open the CDP socket on 127.0.0.1:9222');
  });

  it('gives up on a socket that never opens', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('fetch', async () => ({ json: async () => [calendarTarget] }));
      class SilentSocket {
        close() {}
      }
      vi.stubGlobal('WebSocket', SilentSocket);
      const output = collector();

      const pending = createCdpTransport({})({ ...output });
      await vi.advanceTimersByTimeAsync(10_000);
      const result = await pending;

      expect(result.transportError).toBe('cdp-socket');
      expect(output.lines.join('\n')).toContain('did not open within 10s');
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports an evaluation whose page connection closes as a CDP failure', async () => {
    vi.stubGlobal('fetch', async () => ({ json: async () => [calendarTarget] }));
    class ClosingSocket {
      constructor() {
        Promise.resolve().then(() => this.onopen?.());
      }

      addEventListener(type, fn) {
        if (type === 'close') this.onClose = fn;
      }

      removeEventListener() {}

      send() {
        Promise.resolve().then(() => this.onClose?.());
      }

      close() {}
    }
    vi.stubGlobal('WebSocket', ClosingSocket);
    const output = collector();

    const result = await createCdpTransport({})({ ...output });

    expect(result).toEqual({ ok: false, status: 0, transportError: 'cdp-socket' });
    expect(output.lines.join('\n')).toContain('did not complete');
  });

  it('discovers the account from the page and asks it for the feed', async () => {
    vi.stubGlobal('fetch', async () => ({ json: async () => [calendarTarget] }));
    vi.stubGlobal('WebSocket', FakeSocket);
    const output = collector();

    const result = await createCdpTransport({})({ rangeDays: 7, ...output });

    expect(result.ok).toBe(true);
    expect(FakeSocket.last.url).toBe(calendarTarget.webSocketDebuggerUrl);
    expect(output.lines).toContain('✓ Attached to page at calendar.google.com');
    expect(output.lines.join('\n')).not.toContain('test.account@example.com');
    expect(output.lines).toContain('  Account index: /u/3');
    expect(output.lines).toContain('  Discovered 2 subscribed calendar(s)');
    expect(output.lines).toContain('  Querying calendar sync feed (7 days range)...');
    expect(FakeSocket.last.expressions[2]).toContain('/calendar/u/3/sync.prefetcheventrange');
    expect(FakeSocket.last.expressions[2]).toContain('c@d.com');
    expect(FakeSocket.last.closed).toBe(true);
  });

  it('treats a calendar page that loads but never populates as page-not-ready', async () => {
    vi.stubGlobal('fetch', async () => ({ json: async () => [calendarTarget] }));
    vi.stubGlobal('WebSocket', FakeSocket);
    FakeSocket.discovery = { calendarCount: 0, ids: [], accountIndex: '0' };
    const output = collector();

    try {
      const result = await createCdpTransport({
        calendarDiscoveryTimeoutMs: 10,
        calendarDiscoveryPollMs: 1,
      })({ ...output });

      expect(result).toEqual({ ok: false, status: 0, transportError: 'page-not-ready' });
      expect(output.lines.join('\n')).toContain('listed no calendars');
    } finally {
      FakeSocket.discovery = undefined;
    }
  });
});

describe('evaluating an answer', () => {
  it('passes a payload that satisfies every structural check', async () => {
    const result = await runOn({ ok: true, status: 200, text: wire(feedPayload([liveTuple()])) });

    expect(result.exitCode).toBe(0);
    expect(result.reason).toBe('passed');
    expect(result.checks.filter((check) => check.status === 'fail')).toEqual([]);
    expect(result.output).toContain('CANARY PASSED');
  });

  it('keeps everything it saw in memory and prints no event content', async () => {
    const result = await runOn({ ok: true, status: 200, text: wire(feedPayload([liveTuple()])) });

    expect(result.output).not.toContain('Secret Title');
    expect(result.output).not.toContain('Secret Guest');
    expect(result.output).not.toContain('guest@example.com');
    expect(result.output).not.toContain('secret-code');
  });

  it('names an index holding data the schema does not pin', async () => {
    const tuple = liveTuple();
    tuple[70] = 'unexpected';
    const result = await runOn({ ok: true, status: 200, text: wire(feedPayload([tuple])) });

    expect(result.checks.find((check) => check.name === 'Schema Drift Diff').detail).toContain(
      '[70]',
    );
  });

  it('fails when the action token has moved', async () => {
    const payload = feedPayload([liveTuple()]);
    payload[0][0] = 'prefetcheventrangeaction.something-else';
    const result = await runOn({ ok: true, status: 200, text: wire(payload) });

    expect(result.exitCode).toBe(1);
    expect(result.reason).toBe('failed');
    expect(result.checks.find((check) => check.name === 'Action Token').status).toBe('fail');
    expect(result.output).toContain('CANARY FAILED: 1 structural check(s) reported failure.');
  });

  it('reads a 401 as an expired session rather than a broken feed', async () => {
    const result = await runOn({ ok: false, status: 401, text: '' });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('auth-expired');
    expect(result.output).toContain('[AUTH EXPIRED]');
  });

  it('prints the sign-in help its driver supplied under an expired session', async () => {
    const result = await runOn(
      { ok: false, status: 401, text: '' },
      { authHelp: { signedOut: '  Sign in again as the test account in that browser first.' } },
    );

    expect(result.reason).toBe('auth-expired');
    expect(result.output).toContain('Sign in again as the test account in that browser first.');
  });

  it('prints the other help line under the unauthenticated error envelope', async () => {
    const result = await runOn(
      { ok: true, status: 200, text: wire([['er', null, '401']]) },
      { authHelp: { envelope: '  Sign in again, then leave the calendar tab open.' } },
    );

    expect(result.reason).toBe('auth-expired');
    expect(result.output).toContain('Sign in again, then leave the calendar tab open.');
  });

  it('prints no help line of its own when the driver names none', async () => {
    const result = await runOn({ ok: true, status: 200, text: wire([['er', null, '401']]) });

    expect(result.output).not.toContain('Magical demo window');
  });

  it('reads a sign-in page served with 200 as an expired session', async () => {
    const result = await runOn({ ok: true, status: 200, text: '<html>ServiceLogin</html>' });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('auth-expired');
  });

  it('reads the other unauthenticated answer, the error envelope', async () => {
    const result = await runOn({ ok: true, status: 200, text: wire([['er', null, '401']]) });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('auth-expired');
    // No check has judged a feed, so unlike the 401 path it reports no rows either.
    expect(result.checks).toEqual([]);
  });

  it('reports an HTTP error as a failure without inventing checks', async () => {
    const result = await runOn({ ok: false, status: 500, text: '' });

    expect(result.exitCode).toBe(1);
    expect(result.reason).toBe('http-error');
    expect(result.checks).toEqual([]);
    expect(result.output).toContain('[HTTP ERROR] Fetch returned HTTP 500');
  });

  it('fails on a body that is not JSON, after reporting what did parse', async () => {
    const result = await runOn({ ok: true, status: 200, text: '<!doctype html><html></html>' });

    expect(result.exitCode).toBe(1);
    expect(result.reason).toBe('json-parse');
    expect(result.checks.map((check) => check.name)).toEqual(['Anti-XSSI Guard', 'JSON Parse']);
  });

  it('leaves a verdict on the feed alone when the transport never got an answer', async () => {
    const result = await runOn({ ok: false, status: 0, transportError: 'cdp-unreachable' });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('cdp-unreachable');
    expect(result.checks).toEqual([]);
    expect(result.output).toBe('');
  });
});

const requireFromHere = createRequire(import.meta.url);

const calendarDecoderBuild = fileURLToPath(
  new URL('../../../apps/magical/dist/main/calendar-decoder.js', import.meta.url),
);

/**
 * A build of Magical or Magimail reaches Electron as it loads, which plain Node cannot satisfy, so
 * the canary swaps in an inert stand-in for the length of the require. The module below stands in
 * for a build, so these tests need no build to run; the ones after it load the real build where one
 * is present.
 */
describe('loading a built module with Electron stubbed', () => {
  it('answers every read and call on the stand-in with the stand-in itself', () => {
    const stub = withElectronStubbed(() => requireFromHere('electron'));

    expect(typeof stub).toBe('function');
    expect(stub()).toBe(stub);
    expect(stub.app).toBe(stub);
    expect(stub.nativeTheme.on('updated', () => {})).toBe(stub);
    expect(stub.app.getPath('userData')).toBe(stub);
  });

  it('leaves then and __esModule absent, so a default import binds it and awaiting it does not hang', () => {
    const stub = withElectronStubbed(() => requireFromHere('electron'));

    expect(stub.then).toBeUndefined();
    expect(stub.__esModule).toBeUndefined();

    const electronLog = withElectronStubbed(() => requireFromHere('electron-log/main'));
    expect(electronLog.info('loaded')).toBe(electronLog);
  });

  it('stands in for the shared core logger with one that logs nothing and redacts nothing away', () => {
    const logger = withElectronStubbed(() => requireFromHere('@magic-apps/core/logger'));

    const instance = logger.createLogger();
    for (const level of ['info', 'warn', 'error', 'debug', 'verbose', 'silly']) {
      expect(instance[level]('a message')).toBeUndefined();
    }
    expect(logger.redactText('secret')).toBe('secret');
    expect(logger.redactValue({ text: 'secret' })).toEqual({ text: 'secret' });
  });

  it('hands everything else to the real module loader', () => {
    expect(withElectronStubbed(() => requireFromHere('node:path'))).toBe(path);
  });

  it('puts the real module loader back afterwards, and after a load that throws', () => {
    const realLoad = Module._load;
    let loaderInside;
    withElectronStubbed(() => {
      loaderInside = Module._load;
    });

    expect(loaderInside).not.toBe(realLoad);
    expect(Module._load).toBe(realLoad);

    expect(() =>
      withElectronStubbed(() => {
        throw new Error('the build threw as it loaded');
      }),
    ).toThrow('the build threw as it loaded');
    expect(Module._load).toBe(realLoad);
  });

  it('loads a module that reaches Electron at load time, which plain Node refuses', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'canary-electron-stub-'));
    try {
      const file = path.join(dir, 'needs-electron.js');
      writeFileSync(
        file,
        [
          "const { app, nativeTheme } = require('electron');",
          "const log = require('electron-log/main');",
          "const { createLogger } = require('@magic-apps/core/logger');",
          "nativeTheme.on('updated', () => {});",
          "log.info('loaded');",
          "module.exports = { userData: app.getPath('userData'), logger: createLogger() };",
        ].join('\n'),
      );

      expect(() => requireFromHere(file)).toThrow();

      const loaded = withElectronStubbed(() => requireFromHere(file));
      expect(typeof loaded.logger.info).toBe('function');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!existsSync(calendarDecoderBuild))('loading Magical’s built decoder', () => {
  it('loads the built decoder through the Electron stub', () => {
    const decoder = loadCalendarDecoder();

    expect(typeof decoder.parsePrefetchEventRangeResponse).toBe('function');
    expect(typeof decoder.isUnauthenticatedResponse).toBe('function');
    expect(Number.isInteger(decoder.IDX.id)).toBe(true);
  });
});
