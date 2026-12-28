import { createServer } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { DISCOVERY_EXPRESSION } from '../canary/calendar-sync.mjs';
import {
  DEFAULT_ENDPOINT,
  main,
  outcomeSummary,
  parseArgs,
  reportOutcome,
  runLiveWireCheck,
} from './run.mjs';

/**
 * Magical's decoder is what the canary checks, and a test run has no build of it. What these
 * tests exercise is the driver's own side: the endpoint it opens, the summary it prints and the
 * exit code it leaves with, so a decoder of the same shape stands in.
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
  parsePrefetchEventRangeResponse: () => ({ events: [{}], calendars: [{}] }),
};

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

/**
 * A CDP endpoint with a page that answers the canary's two evaluations.
 *
 * The `webSocketDebuggerUrl` reports `canary-chromium.invalid:9222`, a host that cannot resolve,
 * so a run succeeds only if the core opens its socket on the endpoint it listed from. With
 * `withSockets: false` the endpoint lists its targets and refuses the page socket, which is how a
 * dead relay behind a live port answers.
 */
const openStubCdp = async ({
  targets = [
    {
      type: 'page',
      title: 'Stub Calendar burner@example.com',
      url: 'https://calendar.google.com/calendar/u/0/r',
      webSocketDebuggerUrl: 'ws://canary-chromium.invalid:9222/devtools/page/stub-1',
    },
  ],
  fetchAnswer = { ok: true, status: 200, text: wire(feedPayload([liveTuple()])) },
  withSockets = true,
} = {}) => {
  const evaluations = [];
  let connections = 0;

  const server = createServer((req, res) => {
    if (req.url !== '/json/list') {
      res.statusCode = 404;
      res.end();
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(targets));
  });

  const sockets = withSockets ? new WebSocketServer({ server }) : null;
  sockets?.on('connection', (socket) => {
    connections += 1;
    socket.on('message', (raw) => {
      const { id, params } = JSON.parse(raw.toString());
      evaluations.push(params.expression);
      const value =
        params.expression === DISCOVERY_EXPRESSION
          ? { calendarCount: 1, ids: ['primary'], accountIndex: '0' }
          : fetchAnswer;
      socket.send(JSON.stringify({ id, result: { result: { value } } }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}`;

  return {
    endpoint,
    evaluations,
    connections: () => connections,
    close: () =>
      new Promise((resolve) => {
        if (sockets) sockets.close(() => server.close(resolve));
        else server.close(resolve);
      }),
  };
};

let stub;

afterEach(async () => {
  if (stub) {
    await stub.close();
    stub = undefined;
  }
});

describe('the driver command line', () => {
  it('defaults to the port the compose file publishes', () => {
    expect(parseArgs([])).toEqual({
      endpoint: DEFAULT_ENDPOINT,
      allowRemoteEndpoint: false,
      targetMatch: '',
      rangeDays: 14,
      help: false,
    });
  });

  it('reads the endpoint, target filter and range', () => {
    expect(
      parseArgs(['--endpoint', 'http://127.0.0.1:9322', '--target', 'canary', '--range', '7']),
    ).toEqual({
      endpoint: 'http://127.0.0.1:9322',
      allowRemoteEndpoint: false,
      targetMatch: 'canary',
      rangeDays: 7,
      help: false,
    });
  });

  it('takes an endpoint on another host only when the caller opts in', () => {
    expect(
      parseArgs(['--endpoint', 'http://box.example.com:9222', '--allow-remote-endpoint']),
    ).toEqual({
      endpoint: 'http://box.example.com:9222',
      allowRemoteEndpoint: true,
      targetMatch: '',
      rangeDays: 14,
      help: false,
    });
  });

  it.each([
    [['--port', '9322'], /Unknown argument/],
    [['--endpoint'], /needs a value/],
    [['--endpoint', 'not-a-url'], /not a URL/],
    [['--endpoint', 'ftp://127.0.0.1:9222'], /http or https/],
    [['--endpoint', 'http://box.example.com:9222'], /must be on this machine/],
    [['--range', '0'], /positive whole number/],
    [['--range', '7days'], /positive whole number/],
    [['--target'], /needs a value/],
  ])('refuses what it would have to guess at: %j', (argv, message) => {
    expect(() => parseArgs(argv)).toThrow(message);
  });

  it('takes an endpoint on this machine, by name or by address', () => {
    expect(parseArgs(['--endpoint', 'http://localhost:9222']).endpoint).toBe(
      'http://localhost:9222',
    );
    expect(parseArgs(['--endpoint', 'http://[::1]:9222']).endpoint).toBe('http://[::1]:9222');
  });

  it('prints usage for --help without loading Magical', async () => {
    const output = collector();

    const code = await main(['--help'], output);

    expect(code).toBe(0);
    expect(output.lines.join('\n')).toContain('Usage: node tools/canary-box/run.mjs');
  });

  it('turns a bad argument into usage and exit code 1', async () => {
    const output = collector();

    const code = await main(['--nope'], output);

    expect(code).toBe(1);
    expect(output.lines.join('\n')).toContain('Unknown argument: --nope');
  });
});

describe('summarising an outcome', () => {
  it.each([
    ['passed', 0],
    ['auth-expired', 2],
    ['cdp-unreachable', 2],
    ['cdp-socket', 2],
    ['no-calendar-target', 2],
    ['failed', 1],
    ['http-error', 1],
    ['json-parse', 1],
  ])('keeps the core exit code for %s and says what to do', (reason, exitCode) => {
    const summary = outcomeSummary({ exitCode, reason, checks: [] });

    expect(summary.exitCode).toBe(exitCode);
    expect(summary.lines.join('\n')).toContain(`exit ${exitCode}`);
  });

  it('sends a pass to stdout and a failure to stderr', () => {
    const passed = collector();
    const failed = collector();

    reportOutcome(
      { exitCode: 0, reason: 'passed', checks: [] },
      {
        log: passed.log,
        logError: passed.logError,
      },
    );
    reportOutcome(
      { exitCode: 2, reason: 'auth-expired', checks: [] },
      {
        log: () => failed.lines.push('(stdout)'),
        logError: failed.logError,
      },
    );

    expect(passed.lines.join('\n')).toContain('Live wire check passed');
    expect(failed.lines.join('\n')).toContain('web VNC');
    expect(failed.lines.join('\n')).not.toContain('(stdout)');
  });

  it('names the container command when CDP is not answering', () => {
    const lines = outcomeSummary({ exitCode: 2, reason: 'cdp-unreachable', checks: [] }).lines;

    expect(lines.join('\n')).toContain('docker compose -f tools/canary-box/compose.yaml up -d');
  });

  it('names the page to open when no calendar target is awake', () => {
    const lines = outcomeSummary({ exitCode: 2, reason: 'no-calendar-target', checks: [] }).lines;

    expect(lines.join('\n')).toContain('https://calendar.google.com');
  });

  it('counts the failing checks when the feed no longer matches', () => {
    const checks = [
      { name: 'Action Token', status: 'fail', detail: '' },
      { name: 'Sync Token', status: 'pass', detail: '' },
      { name: 'Pinned Indices', status: 'fail', detail: '' },
    ];
    const lines = outcomeSummary({ exitCode: 1, reason: 'failed', checks }).lines;

    expect(lines.join('\n')).toContain('2 structural check(s) failed');
  });

  it('counts the skipped checks in a pass, so an unseeded calendar reads as one', () => {
    const checks = [
      { name: 'Anti-XSSI Guard', status: 'pass', detail: '' },
      { name: 'JSON Parse', status: 'pass', detail: '' },
      { name: 'Coverage: Attendees', status: 'skip', detail: '' },
      { name: 'Coverage: All-Day', status: 'skip', detail: '' },
    ];
    const lines = outcomeSummary({ exitCode: 0, reason: 'passed', checks }).lines;

    expect(lines.join('\n')).toContain('(4 checks, 2 skipped, exit 0)');
  });

  it('names the container when the page socket is the thing that failed', () => {
    const lines = outcomeSummary({ exitCode: 2, reason: 'cdp-socket', checks: [] }).lines;

    expect(lines.join('\n')).toContain('never opened or stopped answering');
    expect(lines.join('\n')).toContain('docker compose -f tools/canary-box/compose.yaml ps');
  });
});

describe('running against a stub CDP endpoint', () => {
  it('rewrites the reported socket host and reports a passing wire check', async () => {
    stub = await openStubCdp();
    const output = collector();

    const result = await runLiveWireCheck({
      endpoint: stub.endpoint,
      decoder,
      log: output.log,
      logError: output.logError,
    });

    expect(result.exitCode).toBe(0);
    expect(result.reason).toBe('passed');
    expect(stub.connections()).toBe(1);
    expect(stub.evaluations).toHaveLength(2);
    expect(output.lines.join('\n')).toContain('Live wire check passed');
    expect(output.lines.join('\n')).not.toContain('canary-chromium.invalid');
    expect(output.lines.join('\n')).not.toContain('Secret Title');
    expect(output.lines.join('\n')).not.toContain('guest@example.com');
    expect(output.lines.join('\n')).not.toContain('secret-code');
    expect(output.lines.join('\n')).not.toContain('burner@example.com');
  });

  it('reports a 401 from the signed-in page as an expired session and exits 2', async () => {
    stub = await openStubCdp({ fetchAnswer: { ok: false, status: 401, text: '' } });
    const output = collector();

    const result = await runLiveWireCheck({
      endpoint: stub.endpoint,
      decoder,
      log: output.log,
      logError: output.logError,
    });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('auth-expired');
    expect(output.lines.join('\n')).toContain('[AUTH EXPIRED]');
    expect(output.lines.join('\n')).toContain("container's web VNC");
  });

  it('reports an endpoint with no calendar page as a run that was not judged', async () => {
    stub = await openStubCdp({
      targets: [
        {
          type: 'page',
          title: 'Sign in - Google Accounts',
          url: 'https://accounts.google.com/v3/signin',
          webSocketDebuggerUrl: 'ws://canary-chromium.invalid:9222/devtools/page/signin',
        },
      ],
    });
    const output = collector();

    const result = await runLiveWireCheck({
      endpoint: stub.endpoint,
      decoder,
      log: output.log,
      logError: output.logError,
    });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('no-calendar-target');
    expect(output.lines.join('\n')).toContain('no calendar.google.com page is open');
  });

  it('reports an unreachable endpoint as a run that was not judged', async () => {
    const closed = await openStubCdp();
    const { endpoint } = closed;
    await closed.close();
    const output = collector();

    const result = await runLiveWireCheck({
      endpoint,
      decoder,
      log: output.log,
      logError: output.logError,
    });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('cdp-unreachable');
    expect(output.lines.join('\n')).toContain('the CDP endpoint is not answering');
  });

  it('reports a page socket that refuses to open as a run that was not judged', async () => {
    stub = await openStubCdp({ withSockets: false });
    const output = collector();

    const result = await runLiveWireCheck({
      endpoint: stub.endpoint,
      decoder,
      log: output.log,
      logError: output.logError,
    });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('cdp-socket');
    expect(output.lines.join('\n')).toContain('never opened or stopped answering');
    expect(output.lines.join('\n')).not.toContain('CANARY FAILED');
  });
});
