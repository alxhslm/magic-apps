import { createServer } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { DISCOVERY_EXPRESSION } from '../canary/calendar-sync.mjs';
import {
  DEFAULT_ENDPOINT,
  combineResults,
  main,
  outcomeSummary,
  parseArgs,
  reportOutcome,
  runLiveChecks,
} from './run.mjs';

/**
 * Magical's decoder and Magimail's Atom poller are what the checks run, and a test run has no
 * builds of them. What these tests exercise is the driver's own side: the endpoint it opens, the
 * checks it runs, the summary it prints and the exit code it leaves with, so modules of the same
 * shape stand in.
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

const ATOM_ID = '1873497444986126337';
const toGmailUrlId = (messageId) =>
  /^\d{17,}$/.test(messageId) ? BigInt(messageId).toString(16) : messageId;

const poller = {
  parseAtomXml: () => ({
    fullCount: 1,
    feedModified: '2026-01-05T09:00:00Z',
    entries: [
      {
        id: ATOM_ID,
        threadId: toGmailUrlId(ATOM_ID),
        from: 'Secret Sender <sender@example.com>',
        subject: 'Secret Subject',
        snippet: 'Secret snippet',
        link: `https://mail.google.com/mail?account_id=1&message_id=${ATOM_ID}&view=conv`,
        issued: '2026-01-05T09:00:00Z',
        modified: '2026-01-05T09:00:01Z',
      },
    ],
  }),
  toGmailUrlId,
  messageArrivedAt: (message) => Date.parse(message.issued),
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

const calendarTarget = {
  type: 'page',
  title: 'Stub Calendar burner@example.com',
  url: 'https://calendar.google.com/calendar/u/0/r',
  webSocketDebuggerUrl: 'ws://canary-chromium.invalid:9222/devtools/page/stub-calendar',
};

const mailTarget = {
  type: 'page',
  title: 'Inbox burner@example.com - Gmail',
  url: 'https://mail.google.com/mail/u/0/#inbox',
  webSocketDebuggerUrl: 'ws://canary-chromium.invalid:9222/devtools/page/stub-mail',
};

/**
 * A CDP endpoint with pages that answer the checks' evaluations.
 *
 * Each `webSocketDebuggerUrl` reports `canary-chromium.invalid:9222`, a host that cannot resolve,
 * so a run succeeds only if the core opens its socket on the endpoint it listed from. With
 * `withSockets: false` the endpoint lists its targets and refuses the page sockets, which is how
 * a dead relay behind a live port answers.
 */
const openStubCdp = async ({
  targets = [calendarTarget, mailTarget],
  fetchAnswer = { ok: true, status: 200, text: wire(feedPayload([liveTuple()])) },
  atomAnswer = { ok: true, status: 200, text: '<feed><fullcount>1</fullcount></feed>' },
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
      let value;
      if (params.expression === DISCOVERY_EXPRESSION) {
        value = { calendarCount: 1, ids: ['primary'], accountIndex: '0' };
      } else if (params.expression.includes('/mail/feed/atom')) {
        value = atomAnswer;
      } else {
        value = fetchAnswer;
      }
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

  it('prints usage for --help without loading the apps', async () => {
    const output = collector();

    const code = await main(['--help'], output);

    expect(code).toBe(0);
    expect(output.lines.join('\n')).toContain('Usage: node tools/canary-box/run.mjs');
    expect(output.lines.join('\n')).toContain('Gmail Atom feed check');
  });

  it('turns a bad argument into usage and exit code 1', async () => {
    const output = collector();

    const code = await main(['--nope'], output);

    expect(code).toBe(1);
    expect(output.lines.join('\n')).toContain('Unknown argument: --nope');
  });
});

describe('combining what the checks returned', () => {
  const passed = { name: 'calendar-sync', exitCode: 0, reason: 'passed', checks: [] };
  const failed = { name: 'calendar-sync', exitCode: 1, reason: 'failed', checks: [] };
  const expired = { name: 'gmail-atom', exitCode: 2, reason: 'auth-expired', checks: [] };
  const atomPassed = { name: 'gmail-atom', exitCode: 0, reason: 'passed', checks: [] };

  it('passes only when every check passed', () => {
    expect(combineResults([passed, atomPassed])).toMatchObject({
      exitCode: 0,
      reason: 'passed',
    });
  });

  it('fails when one check failed and the other passed', () => {
    expect(combineResults([failed, atomPassed])).toMatchObject({ exitCode: 1, reason: 'failed' });
  });

  it('reports a check that never ran as an exit 2, with its reason', () => {
    expect(combineResults([passed, expired])).toMatchObject({
      exitCode: 2,
      reason: 'auth-expired',
    });
  });

  it('lets a failure outrank a check that never ran', () => {
    expect(combineResults([failed, expired])).toMatchObject({ exitCode: 1, reason: 'failed' });
  });
});

describe('summarising an outcome', () => {
  const checksOf = (statuses) => statuses.map((status) => ({ name: 'x', status, detail: '' }));

  it('reports how many checks each feed ran and skipped in a pass', () => {
    const summary = outcomeSummary({
      exitCode: 0,
      results: [
        {
          name: 'calendar-sync',
          exitCode: 0,
          reason: 'passed',
          checks: checksOf(['pass', 'pass', 'skip', 'skip']),
        },
        {
          name: 'gmail-atom',
          exitCode: 0,
          reason: 'passed',
          checks: checksOf(['pass', 'skip']),
        },
      ],
    });

    expect(summary.exitCode).toBe(0);
    expect(summary.lines.join('\n')).toContain(
      '(calendar-sync: 4 checks, 2 skipped; gmail-atom: 2 checks, 1 skipped, exit 0)',
    );
  });

  it('sends a pass to stdout and a failure to stderr', () => {
    const passed = collector();
    const failed = collector();

    reportOutcome(
      {
        exitCode: 0,
        results: [{ name: 'calendar-sync', exitCode: 0, reason: 'passed', checks: [] }],
      },
      { log: passed.log, logError: passed.logError },
    );
    reportOutcome(
      {
        exitCode: 2,
        results: [{ name: 'calendar-sync', exitCode: 2, reason: 'auth-expired', checks: [] }],
      },
      {
        log: () => failed.lines.push('(stdout)'),
        logError: failed.logError,
      },
    );

    expect(passed.lines.join('\n')).toContain('Live wire checks passed');
    expect(failed.lines.join('\n')).toContain('web VNC');
    expect(failed.lines.join('\n')).not.toContain('(stdout)');
  });

  it('names the container command when CDP is not answering', () => {
    const lines = outcomeSummary({
      exitCode: 2,
      results: [
        { name: 'calendar-sync', exitCode: 2, reason: 'cdp-unreachable', checks: [] },
        { name: 'gmail-atom', exitCode: 2, reason: 'cdp-unreachable', checks: [] },
      ],
    }).lines;

    expect(lines.join('\n')).toContain('docker compose -f tools/canary-box/compose.yaml up -d');
    // The shared next step is printed once, however many checks hit it.
    expect(
      lines.filter((line) =>
        line.includes('docker compose -f tools/canary-box/compose.yaml up -d'),
      ),
    ).toHaveLength(1);
  });

  it('names the calendar page when no calendar target is open', () => {
    const lines = outcomeSummary({
      exitCode: 2,
      results: [
        { name: 'calendar-sync', exitCode: 2, reason: 'no-calendar-target', checks: [] },
        { name: 'gmail-atom', exitCode: 0, reason: 'passed', checks: [] },
      ],
    }).lines;

    expect(lines.join('\n')).toContain('no calendar.google.com page is open');
  });

  it('names the mail page when no mail target is open', () => {
    const lines = outcomeSummary({
      exitCode: 2,
      results: [
        { name: 'calendar-sync', exitCode: 0, reason: 'passed', checks: [] },
        { name: 'gmail-atom', exitCode: 2, reason: 'no-mail-target', checks: [] },
      ],
    }).lines;

    expect(lines.join('\n')).toContain('no mail.google.com page is open');
    expect(lines.join('\n')).toContain('Open https://mail.google.com/');
  });

  it('names the page to sign in at for whichever check expired', () => {
    const lines = outcomeSummary({
      exitCode: 2,
      results: [
        { name: 'calendar-sync', exitCode: 2, reason: 'auth-expired', checks: [] },
        { name: 'gmail-atom', exitCode: 2, reason: 'auth-expired', checks: [] },
      ],
    }).lines.join('\n');

    expect(lines).toContain('Sign in again at https://calendar.google.com/');
    expect(lines).toContain('Sign in again at https://mail.google.com/');
  });

  it('counts the failing checks and names the app source to compare each with', () => {
    const results = [
      {
        name: 'calendar-sync',
        exitCode: 1,
        reason: 'failed',
        checks: checksOf(['fail', 'pass', 'fail']),
      },
      {
        name: 'gmail-atom',
        exitCode: 1,
        reason: 'failed',
        checks: checksOf(['fail']),
      },
    ];
    const lines = outcomeSummary({ exitCode: 1, results }).lines.join('\n');

    expect(lines).toContain('calendar-sync failed: 2 structural check(s) failed');
    expect(lines).toContain('apps/magical/src/calendar-decoder.ts');
    expect(lines).toContain('gmail-atom failed: 1 structural check(s) failed');
    expect(lines).toContain('apps/magimail/src/atom-poller.ts');
  });

  it('reports both a check that failed and one that never ran', () => {
    const lines = outcomeSummary({
      exitCode: 1,
      results: [
        { name: 'calendar-sync', exitCode: 1, reason: 'failed', checks: checksOf(['fail']) },
        { name: 'gmail-atom', exitCode: 2, reason: 'auth-expired', checks: [] },
      ],
    }).lines.join('\n');

    expect(lines).toContain('Live wire checks failed (exit 1)');
    expect(lines).toContain('calendar-sync failed: 1 structural check(s) failed');
    expect(lines).toContain('gmail-atom did not run: the burner session is signed out');
  });

  it('names the container when the page socket is the thing that failed', () => {
    const lines = outcomeSummary({
      exitCode: 2,
      results: [{ name: 'calendar-sync', exitCode: 2, reason: 'cdp-socket', checks: [] }],
    }).lines;

    expect(lines.join('\n')).toContain('never opened or stopped answering');
    expect(lines.join('\n')).toContain('docker compose -f tools/canary-box/compose.yaml ps');
  });
});

describe('running against a stub CDP endpoint', () => {
  it('rewrites the reported socket host and reports both checks passing', async () => {
    stub = await openStubCdp();
    const output = collector();

    const result = await runLiveChecks({
      endpoint: stub.endpoint,
      decoder,
      poller,
      log: output.log,
      logError: output.logError,
    });

    expect(result.exitCode).toBe(0);
    expect(result.reason).toBe('passed');
    expect(stub.connections()).toBe(2);
    expect(stub.evaluations).toHaveLength(3);
    expect(result.results.map((check) => check.name)).toEqual(['calendar-sync', 'gmail-atom']);
    expect(output.lines.join('\n')).toContain('Live wire checks passed');
    expect(output.lines.join('\n')).toContain('calendar-sync:');
    expect(output.lines.join('\n')).toContain('gmail-atom:');
    expect(output.lines.join('\n')).not.toContain('canary-chromium.invalid');
    expect(output.lines.join('\n')).not.toContain('Secret Title');
    expect(output.lines.join('\n')).not.toContain('Secret Subject');
    expect(output.lines.join('\n')).not.toContain('guest@example.com');
    expect(output.lines.join('\n')).not.toContain('sender@example.com');
    expect(output.lines.join('\n')).not.toContain('secret-code');
    expect(output.lines.join('\n')).not.toContain('burner@example.com');
  });

  it('reports a 401 from the calendar page as an expired session and exits 2', async () => {
    stub = await openStubCdp({ fetchAnswer: { ok: false, status: 401, text: '' } });
    const output = collector();

    const result = await runLiveChecks({
      endpoint: stub.endpoint,
      decoder,
      poller,
      log: output.log,
      logError: output.logError,
    });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('auth-expired');
    expect(output.lines.join('\n')).toContain('[AUTH EXPIRED]');
    expect(output.lines.join('\n')).toContain('calendar-sync did not run');
    expect(output.lines.join('\n')).toContain("container's web VNC");
  });

  it('reports a 401 from the mail page as an expired session naming the mail page', async () => {
    stub = await openStubCdp({ atomAnswer: { ok: false, status: 401, text: '' } });
    const output = collector();

    const result = await runLiveChecks({
      endpoint: stub.endpoint,
      decoder,
      poller,
      log: output.log,
      logError: output.logError,
    });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('auth-expired');
    expect(output.lines.join('\n')).toContain('gmail-atom did not run');
    expect(output.lines.join('\n')).toContain('Sign in again at https://mail.google.com/');
  });

  it('fails the run when one check drifts even if the other expired', async () => {
    stub = await openStubCdp({
      fetchAnswer: { ok: false, status: 500, text: '' },
      atomAnswer: { ok: false, status: 401, text: '' },
    });
    const output = collector();

    const result = await runLiveChecks({
      endpoint: stub.endpoint,
      decoder,
      poller,
      log: output.log,
      logError: output.logError,
    });

    expect(result.exitCode).toBe(1);
    expect(result.reason).toBe('http-error');
    expect(output.lines.join('\n')).toContain('Live wire checks failed (exit 1)');
    expect(output.lines.join('\n')).toContain('gmail-atom did not run');
  });

  it('reports a mail page that is not open as a run that was not judged', async () => {
    stub = await openStubCdp({ targets: [calendarTarget] });
    const output = collector();

    const result = await runLiveChecks({
      endpoint: stub.endpoint,
      decoder,
      poller,
      log: output.log,
      logError: output.logError,
    });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('no-mail-target');
    expect(output.lines.join('\n')).toContain('no mail.google.com page is open');
  });

  it('reports a calendar page that is not open as a run that was not judged', async () => {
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

    const result = await runLiveChecks({
      endpoint: stub.endpoint,
      decoder,
      poller,
      log: output.log,
      logError: output.logError,
    });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('no-calendar-target');
    expect(output.lines.join('\n')).toContain('no calendar.google.com page is open');
    expect(output.lines.join('\n')).toContain('no mail.google.com page is open');
  });

  it('reports an unreachable endpoint as a run that was not judged', async () => {
    const closed = await openStubCdp();
    const { endpoint } = closed;
    await closed.close();
    const output = collector();

    const result = await runLiveChecks({
      endpoint,
      decoder,
      poller,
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

    const result = await runLiveChecks({
      endpoint: stub.endpoint,
      decoder,
      poller,
      log: output.log,
      logError: output.logError,
    });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('cdp-socket');
    expect(output.lines.join('\n')).toContain('never opened or stopped answering');
    expect(output.lines.join('\n')).not.toContain('CANARY FAILED');
  });
});
