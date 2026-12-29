import { createServer } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { DISCOVERY_EXPRESSION } from './checks/calendar-sync.mjs';
import {
  DEFAULT_ENDPOINT,
  SIGNED_IN_PAGES,
  combineResults,
  main,
  outcomeSummary,
  parseArgs,
  reportOutcome,
  runLiveChecks,
} from './run.mjs';
import {
  BROWSERLESS_INTEGRATION_ENV,
  BROWSERLESS_TOKEN_ENV,
  CANARY_OP_ITEM_ENV,
  createCloudConnector,
} from './browserless/browserless.mjs';
import { openLocalPages } from './local-browser.mjs';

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
  title: 'Stub Calendar test.account@example.com',
  url: 'https://calendar.google.com/calendar/u/0/r',
  webSocketDebuggerUrl: 'ws://canary-chromium.invalid:9222/devtools/page/stub-calendar',
};

const mailTarget = {
  type: 'page',
  title: 'Inbox test.account@example.com - Gmail',
  url: 'https://mail.google.com/mail/u/0/#inbox',
  webSocketDebuggerUrl: 'ws://canary-chromium.invalid:9222/devtools/page/stub-mail',
};

/**
 * A CDP endpoint with pages that answer the checks' evaluations.
 *
 * Each `webSocketDebuggerUrl` reports `canary-chromium.invalid:9222`, a host that cannot resolve,
 * so a run succeeds only if the core opens its socket on the endpoint it listed from. With
 * `withSockets: false` the endpoint lists its targets and refuses the page sockets, which is how
 * a browser that stopped answering behind a live port answers.
 *
 * `PUT /json/new` opens a page the way a local browser does, which is what `--open-pages` uses,
 * and `readyStates` answers the load wait in order, one per page the driver opens.
 */
const openStubCdp = async ({
  targets = [calendarTarget, mailTarget],
  fetchAnswer = { ok: true, status: 200, text: wire(feedPayload([liveTuple()])) },
  atomAnswer = { ok: true, status: 200, text: '<feed><fullcount>1</fullcount></feed>' },
  withSockets = true,
  readyStates = ['complete'],
} = {}) => {
  const evaluations = [];
  const created = [];
  const opened = [...targets];
  const pendingReady = [...readyStates];
  let connections = 0;

  const server = createServer((req, res) => {
    if (req.url === '/json/list') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(opened));
      return;
    }
    if (req.method === 'PUT' && req.url?.startsWith('/json/new?')) {
      const url = decodeURIComponent(req.url.slice('/json/new?'.length));
      const page = {
        type: 'page',
        title: '',
        url,
        webSocketDebuggerUrl: `ws://canary-chromium.invalid:9222/devtools/page/stub-opened-${opened.length + 1}`,
      };
      opened.push(page);
      created.push(url);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(page));
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  const sockets = withSockets ? new WebSocketServer({ server }) : null;
  sockets?.on('connection', (socket) => {
    connections += 1;
    socket.on('message', (raw) => {
      const { id, method, params } = JSON.parse(raw.toString());
      if (method === 'Page.bringToFront') {
        socket.send(JSON.stringify({ id, result: {} }));
        return;
      }
      if (params?.expression === 'document.readyState') {
        const value =
          pendingReady.length > 1 ? pendingReady.shift() : (pendingReady[0] ?? 'complete');
        socket.send(JSON.stringify({ id, result: { result: { value } } }));
        return;
      }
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
    created,
    connections: () => connections,
    close: () =>
      new Promise((resolve) => {
        if (sockets) sockets.close(() => server.close(resolve));
        else server.close(resolve);
      }),
  };
};

/**
 * A Browserless-shaped browser: one socket provisions a browser, lists its targets and attaches a
 * flattened session to each page.
 *
 * Nothing is served over HTTP, which is the difference that matters: the vendor exposes no
 * `/json/list`, so a cloud run has to reach its pages through the browser socket. `token` and
 * `integrationId` are recorded off the connection URL so a test can see what the driver sent,
 * and
 * `readyStates` answers the load wait in order, one per page the driver opens.
 */
const openStubCloud = async ({
  pages = [calendarTarget, mailTarget],
  readyStates = ['complete', 'complete'],
  fetchAnswer = { ok: true, status: 200, text: wire(feedPayload([liveTuple()])) },
  atomAnswer = { ok: true, status: 200, text: '<feed><fullcount>1</fullcount></feed>' },
  refuse = false,
} = {}) => {
  const clouds = [];
  const evaluations = [];

  const server = createServer((req, res) => {
    res.statusCode = 404;
    res.end();
  });

  const sockets = new WebSocketServer({ server });
  sockets.on('connection', (socket, req) => {
    if (refuse) {
      socket.close();
      return;
    }
    const cloud = {
      url: req.url,
      created: [],
      commands: [],
      targets: pages.map((target, index) => ({
        targetId: `target-${index + 1}`,
        type: target.type,
        title: target.title,
        url: target.url,
      })),
      sessions: 0,
    };
    clouds.push(cloud);
    const pendingReady = [...readyStates];

    socket.on('message', (raw) => {
      const { id, method, params = {}, sessionId } = JSON.parse(raw.toString());
      cloud.commands.push(sessionId ? `${method}:${sessionId}` : method);
      const reply = (result, session) => {
        socket.send(JSON.stringify({ id, ...(session ? { sessionId: session } : {}), result }));
      };

      if (sessionId) {
        if (method === 'Runtime.evaluate' && params.expression === 'document.readyState') {
          const value =
            pendingReady.length > 1 ? pendingReady.shift() : (pendingReady[0] ?? 'complete');
          reply({ result: { value } }, sessionId);
          return;
        }
        if (method === 'Runtime.evaluate') {
          evaluations.push(params.expression);
          let value = fetchAnswer;
          if (params.expression === DISCOVERY_EXPRESSION) {
            value = { calendarCount: 1, ids: ['primary'], accountIndex: '0' };
          } else if (params.expression.includes('/mail/feed/atom')) {
            value = atomAnswer;
          }
          reply({ result: { value } }, sessionId);
          return;
        }
        reply({}, sessionId);
        return;
      }

      switch (method) {
        case 'Target.getTargets':
          reply({ targetInfos: cloud.targets });
          return;
        case 'Target.attachToTarget': {
          cloud.sessions += 1;
          reply({ sessionId: `session-${cloud.sessions}` });
          return;
        }
        case 'Target.createTarget': {
          const targetId = `target-${cloud.targets.length + 1}`;
          cloud.targets.push({ targetId, type: 'page', title: '', url: params.url });
          cloud.created.push(params.url);
          reply({ targetId });
          return;
        }
        default:
          // `Target.detachFromTarget` and `Browser.close` need no more than an answer.
          reply({});
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  return {
    /** The URL a cloud run dials, with the credential the test gave it. */
    url: (token = 'stub-token', integrationId = 'op_int_stub') =>
      `ws://127.0.0.1:${port}/stealth?token=${token}${integrationId ? `&integrationId=${integrationId}` : ''}&emulationOs=macos`,
    port,
    clouds,
    evaluations,
    /** Ends the session the way the vendor does when the plan's session cap is reached. */
    drop: () => {
      for (const client of sockets.clients) client.terminate();
    },
    close: () =>
      new Promise((resolve) => {
        for (const client of sockets.clients) client.terminate();
        sockets.close(() => server.close(resolve));
      }),
  };
};

let stub;
let cloudStub;

afterEach(async () => {
  for (const open of [stub, cloudStub]) {
    if (open) await open.close();
  }
  stub = undefined;
  cloudStub = undefined;
});

describe('the driver command line', () => {
  it('defaults to a local Chromium on the usual debug port', () => {
    expect(parseArgs([])).toEqual({
      endpoint: DEFAULT_ENDPOINT,
      allowRemoteEndpoint: false,
      cloud: false,
      cloudIntegration: '',
      opItem: '',
      openPages: false,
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
      cloud: false,
      cloudIntegration: '',
      opItem: '',
      openPages: false,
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
      cloud: false,
      cloudIntegration: '',
      opItem: '',
      openPages: false,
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
    [['--cloud', '--endpoint', 'http://127.0.0.1:9222'], /--endpoint names a CDP endpoint/],
    [['--cloud', '--allow-remote-endpoint'], /--allow-remote-endpoint is for a CDP endpoint/],
    [['--cloud-integration', 'op_int_1'], /pass --cloud/],
    [['--op-item', 'Vault/Item'], /pass --cloud/],
  ])('refuses what it would have to guess at: %j', (argv, message) => {
    expect(() => parseArgs(argv)).toThrow(message);
  });

  it('takes --open-pages on the local path too, since a local browser may lack a page', () => {
    expect(parseArgs(['--endpoint', 'http://127.0.0.1:9222', '--open-pages'])).toMatchObject({
      endpoint: 'http://127.0.0.1:9222',
      cloud: false,
      openPages: true,
    });
  });

  it('reads the cloud switches, leaving the endpoint out of a cloud run', () => {
    expect(
      parseArgs([
        '--cloud',
        '--cloud-integration',
        'op_int_1',
        '--op-item',
        'Vault/Item',
        '--open-pages',
      ]),
    ).toMatchObject({
      cloud: true,
      cloudIntegration: 'op_int_1',
      opItem: 'Vault/Item',
      openPages: true,
      endpoint: DEFAULT_ENDPOINT,
    });
  });

  it('takes an endpoint on this machine, by name or by address', () => {
    expect(parseArgs(['--endpoint', 'http://localhost:9222']).endpoint).toBe(
      'http://localhost:9222',
    );
    expect(parseArgs(['--endpoint', 'http://[::1]:9222']).endpoint).toBe('http://[::1]:9222');
  });

  it('refuses a cloud run with no token, naming the environment variable', async () => {
    const output = collector();

    const code = await main(['--cloud'], { log: output.log, logError: output.logError, env: {} });

    expect(code).toBe(1);
    expect(output.lines.join('\n')).toContain(BROWSERLESS_TOKEN_ENV);
    expect(output.lines.join('\n')).toContain('Export the Browserless API token');
  });

  it('refuses a cloud run with no 1Password integration or item, naming the variable', async () => {
    const first = collector();
    const noIntegration = await main(['--cloud'], {
      log: first.log,
      logError: first.logError,
      env: { BROWSERLESS_TOKEN: 'stub-token' },
    });
    expect(noIntegration).toBe(1);
    expect(first.lines.join('\n')).toContain(BROWSERLESS_INTEGRATION_ENV);

    const second = collector();
    const noItem = await main(['--cloud', '--cloud-integration', 'op_int_1'], {
      log: second.log,
      logError: second.logError,
      env: { BROWSERLESS_TOKEN: 'stub-token' },
    });
    expect(noItem).toBe(1);
    expect(second.lines.join('\n')).toContain(CANARY_OP_ITEM_ENV);
  });

  it('prints usage for --help without loading the apps', async () => {
    const output = collector();

    const code = await main(['--help'], output);

    expect(code).toBe(0);
    expect(output.lines.join('\n')).toContain('Usage: node tools/canary/run.mjs');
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
    expect(failed.lines.join('\n')).toContain('Sign in again at https://calendar.google.com/');
    expect(failed.lines.join('\n')).not.toContain('(stdout)');
  });

  it('names the debug flag for a local Chromium when CDP is not answering', () => {
    const lines = outcomeSummary({
      exitCode: 2,
      results: [
        { name: 'calendar-sync', exitCode: 2, reason: 'cdp-unreachable', checks: [] },
        { name: 'gmail-atom', exitCode: 2, reason: 'cdp-unreachable', checks: [] },
      ],
    }).lines;

    expect(lines.join('\n')).toContain('--remote-debugging-port=9222');
    // The shared next step is printed once, however many checks hit it.
    expect(lines.filter((line) => line.includes('--remote-debugging-port=9222'))).toHaveLength(1);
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
    expect(lines.join('\n')).toContain(
      'Pass --open-pages so the driver opens https://mail.google.com/',
    );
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
    expect(lines).toContain('gmail-atom did not run: the test account session is signed out');
  });

  it('names the browser behind the endpoint when the page socket is the thing that failed', () => {
    const lines = outcomeSummary({
      exitCode: 2,
      results: [{ name: 'calendar-sync', exitCode: 2, reason: 'cdp-socket', checks: [] }],
    }).lines;

    expect(lines.join('\n')).toContain('never opened or stopped answering');
    expect(lines.join('\n')).toContain('still answering CDP');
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
    expect(output.lines.join('\n')).not.toContain('test.account@example.com');
  });

  it('opens the pages a local browser is missing, then runs both checks', async () => {
    stub = await openStubCdp({ targets: [] });
    const output = collector();

    const result = await runLiveChecks({
      endpoint: stub.endpoint,
      decoder,
      poller,
      openPages: () =>
        openLocalPages({
          endpoint: stub.endpoint,
          pages: SIGNED_IN_PAGES,
          log: output.log,
          logError: output.logError,
        }),
      log: output.log,
      logError: output.logError,
    });

    expect(stub.created).toEqual(SIGNED_IN_PAGES);
    expect(result.exitCode).toBe(0);
    expect(result.reason).toBe('passed');
    expect(output.lines.join('\n')).toContain(
      'Opened calendar.google.com in the browser and waited',
    );
    expect(output.lines.join('\n')).toContain('Live wire checks passed');
  });

  it('leaves a page the local browser already has open alone', async () => {
    stub = await openStubCdp();
    const output = collector();

    const result = await runLiveChecks({
      endpoint: stub.endpoint,
      decoder,
      poller,
      openPages: () =>
        openLocalPages({
          endpoint: stub.endpoint,
          pages: SIGNED_IN_PAGES,
          log: output.log,
          logError: output.logError,
        }),
      log: output.log,
      logError: output.logError,
    });

    expect(stub.created).toEqual([]);
    expect(result.exitCode).toBe(0);
    expect(output.lines.join('\n')).toContain('calendar.google.com is already open in the browser');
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
    expect(output.lines.join('\n')).toContain('Sign in again at https://calendar.google.com/');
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

describe('running against a Browserless cloud browser', () => {
  /** A connector pointed at the stub cloud browser, on the stealth route it signs in on. */
  const connectorFor = (cloud, options = {}) =>
    createCloudConnector({ url: cloud.url('stub-token', 'op_int_stub'), ...options });

  it('opens the calendar and mail pages, then passes both checks through one connection', async () => {
    cloudStub = await openStubCloud({ pages: [] });
    const output = collector();
    const cloud = connectorFor(cloudStub, { log: output.log, logError: output.logError });

    const opened = await cloud.openPages({
      pages: SIGNED_IN_PAGES,
      log: output.log,
      logError: output.logError,
    });
    const result = await runLiveChecks({
      connector: cloud.connectToPage,
      cloud: true,
      decoder,
      poller,
      log: output.log,
      logError: output.logError,
    });
    await cloud.close();

    expect(opened.map((entry) => entry.pageHost)).toEqual([
      'calendar.google.com',
      'mail.google.com',
    ]);
    expect(opened.every((entry) => entry.created && entry.loaded)).toBe(true);
    // A fresh session has no tabs, so both pages were opened in it, and nothing else.
    expect(cloudStub.clouds[0].created).toEqual([
      'https://calendar.google.com/',
      'https://mail.google.com/',
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.reason).toBe('passed');
    expect(result.results.map((check) => check.name)).toEqual(['calendar-sync', 'gmail-atom']);
    // One session for the whole run: a second connection would be a second browser.
    expect(cloudStub.clouds).toHaveLength(1);
    const printed = output.lines.join('\n');
    expect(printed).toContain('Live wire checks passed');
    expect(printed).not.toContain('stub-token');
    expect(printed).not.toContain('Secret Title');
    expect(printed).not.toContain('Secret Subject');
    expect(printed).not.toContain('test.account@example.com');
  });

  it('names the 1Password sign-in when the cloud session is signed out', async () => {
    cloudStub = await openStubCloud({ fetchAnswer: { ok: false, status: 401, text: '' } });
    const output = collector();
    const cloud = connectorFor(cloudStub, { log: output.log, logError: output.logError });

    const result = await runLiveChecks({
      connector: cloud.connectToPage,
      cloud: true,
      decoder,
      poller,
      log: output.log,
      logError: output.logError,
    });
    await cloud.close();

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('auth-expired');
    const printed = output.lines.join('\n');
    expect(printed).toContain('Google sent the Browserless session to sign in');
    expect(printed).toContain('1Password service account is connected in Browserless');
    // A local Chromium's own procedure is not the one to take, so it is not offered.
    expect(printed).not.toContain('in that browser');
  });

  it('reports a socket that never opened as not judged, naming the token and the units', async () => {
    // A port nothing listens on, which is how a refused browser socket answers.
    const closed = await openStubCloud();
    const { port } = closed;
    await closed.close();
    const output = collector();
    const cloud = createCloudConnector({
      url: `ws://127.0.0.1:${port}/stealth?token=stub-token&integrationId=op_int_stub&emulationOs=macos`,
      log: output.log,
      logError: output.logError,
    });

    const result = await runLiveChecks({
      connector: cloud.connectToPage,
      cloud: true,
      decoder,
      poller,
      log: output.log,
      logError: output.logError,
    });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('cdp-unreachable');
    const printed = output.lines.join('\n');
    expect(printed).toContain('the Browserless browser did not answer');
    expect(printed).toContain('BROWSERLESS_TOKEN');
    expect(printed).not.toContain('stub-token');
    expect(printed).not.toContain('--remote-debugging-port');
  });

  it('reports a session the vendor ended as its own reason, without naming a plan limit', async () => {
    cloudStub = await openStubCloud();
    const output = collector();
    const cloud = connectorFor(cloudStub, { log: output.log, logError: output.logError });

    // One attach first, since a session that never opened is a different reason; then the vendor
    // ends the session, as it does when a free-plan cap is reached.
    const attached = await cloud.connectToPage({
      pageHost: 'calendar.google.com',
      noTargetReason: 'no-calendar-target',
    });
    attached.ws.close();
    cloudStub.drop();
    const result = await runLiveChecks({
      connector: cloud.connectToPage,
      sessionEnded: cloud.sessionEnded,
      cloud: true,
      decoder,
      poller,
      log: output.log,
      logError: output.logError,
    });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('cloud-session-closed');
    const printed = output.lines.join('\n');
    expect(printed).toContain('the Browserless session ended before the check finished');
    expect(printed).toContain('The vendor ends long sessions');
    expect(printed).not.toContain('free-plan');
    expect(printed).not.toContain('browserless profile refresh');
  });

  it('sends the token and integration to the vendor and never prints either', async () => {
    cloudStub = await openStubCloud();
    const output = collector();
    const cloud = createCloudConnector({
      url: cloudStub.url('s3cret-token', 'op_int_stub'),
      log: output.log,
      logError: output.logError,
    });

    const page = await cloud.connectToPage({
      pageHost: 'calendar.google.com',
      noTargetReason: 'no-calendar-target',
      log: output.log,
      logError: output.logError,
    });
    page.ws.close();
    await cloud.close();

    expect(cloudStub.clouds[0].url).toBe(
      '/stealth?token=s3cret-token&integrationId=op_int_stub&emulationOs=macos',
    );
    expect(output.lines.join('\n')).not.toContain('s3cret-token');
    expect(output.lines.join('\n')).toContain(
      'Connecting to the Browserless browser on 127.0.0.1:',
    );
  });

  it('reports pages Google sent to sign in as an expired session, not as drift', async () => {
    cloudStub = await openStubCloud({
      pages: [
        {
          type: 'page',
          title: 'Sign in - Google Accounts',
          url: 'https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Fcalendar.google.com%2Fcalendar%2Fr',
        },
        {
          type: 'page',
          title: 'Sign in - Google Accounts',
          url: 'https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Fmail.google.com%2Fmail%2Fu%2F0%2F',
        },
      ],
    });
    const output = collector();
    const cloud = connectorFor(cloudStub, { log: output.log, logError: output.logError });

    const result = await runLiveChecks({
      connector: cloud.connectToPage,
      cloud: true,
      decoder,
      poller,
      log: output.log,
      logError: output.logError,
    });
    await cloud.close();

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('auth-expired');
    expect(result.results.map((check) => check.reason)).toEqual(['auth-expired', 'auth-expired']);
    const printed = output.lines.join('\n');
    expect(printed).toContain('1Password service account is connected in Browserless');
    expect(printed).not.toContain('CANARY FAILED');
    expect(printed).not.toContain('Sign in - Google Accounts');
  });

  it('reports a cloud browser with no calendar page as not judged, and says to open the pages', async () => {
    cloudStub = await openStubCloud({ pages: [] });
    const output = collector();
    const cloud = connectorFor(cloudStub, { log: output.log, logError: output.logError });

    const result = await runLiveChecks({
      connector: cloud.connectToPage,
      cloud: true,
      decoder,
      poller,
      log: output.log,
      logError: output.logError,
    });
    await cloud.close();

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('no-calendar-target');
    expect(output.lines.join('\n')).toContain('--open-pages');
  });
});
