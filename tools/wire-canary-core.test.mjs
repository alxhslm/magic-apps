import { describe, expect, it, vi, afterEach } from 'vitest';
import vm from 'node:vm';
import {
  CALENDAR_ORIGIN,
  DISCOVERY_EXPRESSION,
  buildCanaryBody,
  buildFetchExpression,
  createCdpTransport,
  createDirectFetchTransport,
  runWireCanary,
} from './wire-canary-core.mjs';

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

describe('a direct fetch transport', () => {
  it('posts the canary body to the rpc on the calendar origin', async () => {
    const calls = [];
    const transport = createDirectFetchTransport({
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        return { ok: true, status: 200, text: async () => 'BODY' };
      },
      calendarIds: ['primary'],
      accountIndex: '2',
    });

    const result = await transport({ rangeDays: 7 });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${CALENDAR_ORIGIN}/calendar/u/2/sync.prefetcheventrange`);
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].init.body).toBe(buildCanaryBody(['primary'], 7));
    expect(result).toEqual({ ok: true, status: 200, text: 'BODY' });
  });

  it('reports a fetch that never reached Google as a status of 0', async () => {
    const transport = createDirectFetchTransport({
      fetchImpl: async () => {
        throw new Error('connect ECONNREFUSED');
      },
    });

    const result = await transport({});

    expect(result.ok).toBe(false);
    expect(result.status).toBe(0);
    expect(result.error).toContain('ECONNREFUSED');
  });

  it('refuses to build a transport with nothing to fetch through', () => {
    expect(() => createDirectFetchTransport({})).toThrow(/fetch implementation/);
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
        ? { calendarCount: 2, ids: ['a@b.com', 'c@d.com'], accountIndex: '3' }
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
  webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/page/1',
};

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
      unreachableHelp: ['  Start the canary container:'],
    })({ ...output });

    expect(output.lines).toContain('  Start the canary container:');
    expect(output.lines.join('\n')).not.toContain('Magical');
  });

  it('opens the socket on the URL its driver maps the reported one to', async () => {
    vi.stubGlobal('fetch', async () => ({ json: async () => [calendarTarget] }));
    vi.stubGlobal('WebSocket', FakeSocket);
    const output = collector();

    const result = await createCdpTransport({
      rewriteWebSocketUrl: (url) => url.replace('127.0.0.1:9223', '127.0.0.1:9999'),
    })({ ...output });

    expect(result.ok).toBe(true);
    expect(FakeSocket.last.url).toBe('ws://127.0.0.1:9999/devtools/page/1');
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

  it('refuses to run against a page that is not a calendar, naming what it did find', async () => {
    vi.stubGlobal('fetch', async () => ({
      json: async () => [
        { type: 'page', title: 'Gmail', url: 'https://mail.google.com/mail/u/0/' },
        calendarTarget,
      ],
    }));
    const output = collector();

    // `--target` names the account by its title, so a non-matching title is not eligible.
    const result = await createCdpTransport({ targetMatch: 'someone-else' })({ ...output });

    expect(result.transportError).toBe('no-calendar-target');
    expect(output.lines.join('\n')).toContain('✗ No active calendar.google.com target found');
    expect(output.lines.join('\n')).toContain('[page] Gmail');
  });

  it('discovers the account from the page and asks it for the feed', async () => {
    vi.stubGlobal('fetch', async () => ({ json: async () => [calendarTarget] }));
    vi.stubGlobal('WebSocket', FakeSocket);
    const output = collector();

    const result = await createCdpTransport({})({ rangeDays: 7, ...output });

    expect(result.ok).toBe(true);
    expect(FakeSocket.last.url).toBe(calendarTarget.webSocketDebuggerUrl);
    expect(output.lines).toContain('✓ Attached to page target: "Test Calendar"');
    expect(output.lines).toContain('  Account index: /u/3');
    expect(output.lines).toContain('  Discovered 2 subscribed calendar(s)');
    expect(output.lines).toContain('  Querying calendar sync feed (7 days range)...');
    expect(FakeSocket.last.expressions[1]).toContain('/calendar/u/3/sync.prefetcheventrange');
    expect(FakeSocket.last.expressions[1]).toContain('c@d.com');
    expect(FakeSocket.last.closed).toBe(true);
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
      { ok: true, status: 200, text: wire([['er', null, '401']]) },
      { authHelp: "  Sign in again over the container's web VNC." },
    );

    expect(result.reason).toBe('auth-expired');
    expect(result.output).toContain("Sign in again over the container's web VNC.");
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
