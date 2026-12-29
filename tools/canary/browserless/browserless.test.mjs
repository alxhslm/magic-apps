import { createServer } from 'node:http';
import { URL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { ArgumentError, sendCdp } from '../checks/calendar-sync.mjs';
import {
  BROWSERLESS_TOKEN_ENV,
  DEFAULT_CLOUD_HOST,
  REDACTED,
  buildCloudUrl,
  createCloudBrowser,
  createCloudConnector,
  createRedactor,
  redactingWriter,
} from './browserless.mjs';

function collector() {
  const lines = [];
  const push = (...args) =>
    lines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  return { lines, log: push, logError: push };
}

/** The pages the driver asks its adapter to open, which a fresh cloud session has none of. */
const SIGNED_IN_PAGES = ['https://calendar.google.com/', 'https://mail.google.com/'];

const calendarPage = {
  type: 'page',
  title: 'Calendar test.account@example.com',
  url: 'https://calendar.google.com/calendar/u/0/r',
};

const mailPage = {
  type: 'page',
  title: 'Inbox test.account@example.com - Gmail',
  url: 'https://mail.google.com/mail/u/0/#inbox',
};

/**
 * A Browserless-shaped browser: one WebSocket per session, no HTTP at all.
 *
 * The vendor provisions a browser per connection and exposes no `/json/list`, so the stub answers
 * `Target.getTargets` and `Target.attachToTarget` on the browser socket and replies to a page
 * command on the flattened session it was sent with. `readyStates` answers the load wait in
 * order, repeating its last value.
 */
const openStubCloud = async ({
  pages = [calendarPage, mailPage],
  readyStates = ['complete'],
} = {}) => {
  const clouds = [];
  const evaluations = [];

  const server = createServer((req, res) => {
    res.statusCode = 404;
    res.end();
  });

  const sockets = new WebSocketServer({ server });
  sockets.on('connection', (socket, req) => {
    const cloud = {
      url: req.url,
      created: [],
      commands: [],
      attachCalls: 0,
      readyStatePolls: 0,
      targets: pages.map((page, index) => ({
        targetId: `target-${index + 1}`,
        type: page.type,
        title: page.title,
        url: page.url,
      })),
    };
    clouds.push(cloud);
    const pendingReady = [...readyStates];

    socket.on('message', (raw) => {
      const { id, method, params = {}, sessionId } = JSON.parse(raw.toString());
      cloud.commands.push({ method, params, sessionId });
      const reply = (result, session) =>
        socket.send(JSON.stringify({ id, ...(session ? { sessionId: session } : {}), result }));

      if (sessionId) {
        if (method === 'Runtime.evaluate' && params.expression === 'document.readyState') {
          cloud.readyStatePolls += 1;
          const value =
            pendingReady.length > 1 ? pendingReady.shift() : (pendingReady[0] ?? 'complete');
          reply({ result: { value } }, sessionId);
          return;
        }
        if (method === 'Runtime.evaluate') {
          evaluations.push(params.expression);
          reply({ result: { value: { ok: true, status: 200, text: 'PAGE ANSWER' } } }, sessionId);
          return;
        }
        reply({}, sessionId);
        return;
      }

      if (method === 'Target.getTargets') {
        reply({ targetInfos: cloud.targets });
        return;
      }
      if (method === 'Target.attachToTarget') {
        cloud.attachCalls += 1;
        reply({ sessionId: `session-${cloud.attachCalls}` });
        return;
      }
      if (method === 'Target.createTarget') {
        const targetId = `target-${cloud.targets.length + 1}`;
        cloud.targets.push({ targetId, type: 'page', title: '', url: params.url });
        cloud.created.push(params.url);
        reply({ targetId });
        return;
      }
      reply({});
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  return {
    url: (token = 'stub-token', integrationId = 'op_int_stub') =>
      `ws://127.0.0.1:${port}/stealth?token=${token}${integrationId ? `&integrationId=${integrationId}` : ''}&emulationOs=macos`,
    port,
    clouds,
    evaluations,
    close: () =>
      new Promise((resolve) => {
        for (const client of sockets.clients) client.terminate();
        sockets.close(() => server.close(resolve));
      }),
  };
};

/** Waits for a socket to notice what the other end did, which arrives on a later tick. */
async function waitUntil(predicate, attempts = 100) {
  for (let i = 0; i < attempts; i += 1) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return predicate();
}

let stub;

afterEach(async () => {
  if (stub) {
    await stub.close();
    stub = undefined;
  }
});

describe('the Browserless connection URL', () => {
  it('names the vendor host, the stealth path, the token, the integration and the OS identity', () => {
    const url = new URL(buildCloudUrl({ token: 'token-1', integrationId: 'op_int_1' }));

    expect(url.protocol).toBe('wss:');
    expect(url.host).toBe(DEFAULT_CLOUD_HOST);
    expect(url.pathname).toBe('/stealth');
    expect(url.searchParams.get('token')).toBe('token-1');
    expect(url.searchParams.get('integrationId')).toBe('op_int_1');
    expect(url.searchParams.get('emulationOs')).toBe('macos');
    expect(url.searchParams.has('profile')).toBe(false);
  });

  it('leaves the integration out when none is named', () => {
    const bare = new URL(buildCloudUrl({ token: 'token-1' }));

    expect(bare.searchParams.has('integrationId')).toBe(false);
    expect(bare.searchParams.has('profile')).toBe(false);
    expect(bare.searchParams.get('token')).toBe('token-1');
  });

  it('encodes a token that carries reserved characters', () => {
    const url = new URL(buildCloudUrl({ token: 'a+b/c=d', integrationId: 'op_int_1' }));

    expect(url.searchParams.get('token')).toBe('a+b/c=d');
    expect(url.toString()).not.toContain('token=a+b/c=d');
  });

  it('refuses to build one with no token, naming the environment variable', () => {
    expect(() => buildCloudUrl({ token: '' })).toThrow(ArgumentError);
    expect(() => buildCloudUrl({ token: '', integrationId: 'op_int_1' })).toThrow(
      BROWSERLESS_TOKEN_ENV,
    );
  });
});

describe('redacting the token', () => {
  it('masks the token, its encoded form and any token query value', () => {
    const redact = createRedactor('s3cret+token');

    expect(redact('the token is s3cret+token here')).toBe(`the token is ${REDACTED} here`);
    expect(redact('wss://host/stealth?token=s3cret%2Btoken&integrationId=op_int_1')).toBe(
      `wss://host/stealth?token=${REDACTED}&integrationId=op_int_1`,
    );
    // A URL carrying a different value for the same parameter is masked too, so a token that
    // reached an error this module never formatted still cannot be printed.
    expect(redact('wss://host/stealth?token=another-token')).toBe(
      `wss://host/stealth?token=${REDACTED}`,
    );
    expect(redact('the token is s3cret%2Btoken here')).toBe(`the token is ${REDACTED} here`);
    expect(redact('nothing secret on this line')).toBe('nothing secret on this line');
  });

  it('masks every argument a writer is handed', () => {
    const printed = [];
    const log = redactingWriter(
      (...args) => printed.push(args.join(' ')),
      createRedactor('s3cret'),
    );

    log('connecting to', 'wss://host/stealth?token=s3cret', 's3cret');

    expect(printed.join('\n')).not.toContain('s3cret');
    expect(printed.join('\n')).toContain(REDACTED);
  });
});

describe('a cloud browser session', () => {
  it('lists the pages and attaches with a flattened session on one socket', async () => {
    stub = await openStubCloud();
    const browser = createCloudBrowser({ url: stub.url() });

    const pages = await browser.listPages();
    const socket = await browser.attach('target-1');
    const reply = await sendCdp(socket, 'Runtime.evaluate', { expression: '1+1' });
    socket.close();
    await browser.close();

    expect(pages.map((page) => page.targetId)).toEqual(['target-1', 'target-2']);
    expect(reply.result.result.value).toMatchObject({ ok: true, status: 200 });
    // One session for the run: a second connection provisions a second browser.
    expect(stub.clouds).toHaveLength(1);
    const browserCommands = stub.clouds[0].commands.filter((entry) => !entry.sessionId);
    expect(browserCommands.map((entry) => entry.method)).toContain('Target.getTargets');
    const attach = browserCommands.find((entry) => entry.method === 'Target.attachToTarget');
    expect(attach.params).toEqual({ targetId: 'target-1', flatten: true });
    // Each page command carries the session id the attach answered with.
    const pageCommand = stub.clouds[0].commands.find((entry) => entry.sessionId);
    expect(pageCommand.sessionId).toBe('session-1');
    // Closing the run ends the vendor's session rather than leaving it to its own timeout.
    expect(browserCommands.map((entry) => entry.method)).toContain('Browser.close');
  });

  it('opens a page in the session and answers its target id', async () => {
    stub = await openStubCloud({ pages: [] });
    const browser = createCloudBrowser({ url: stub.url() });

    const targetId = await browser.openPage('https://calendar.google.com/');
    await browser.close();

    expect(targetId).toBe('target-1');
    expect(stub.clouds[0].created).toEqual(['https://calendar.google.com/']);
  });

  it('detaches a page without ending the browser', async () => {
    stub = await openStubCloud();
    const browser = createCloudBrowser({ url: stub.url() });

    const first = await browser.attach('target-1');
    first.close();
    const second = await browser.attach('target-2');
    second.close();
    await browser.close();

    const methods = stub.clouds[0].commands.map((entry) => entry.method);
    expect(methods.filter((method) => method === 'Target.detachFromTarget')).toHaveLength(2);
    expect(methods).toContain('Browser.close');
    expect(stub.clouds).toHaveLength(1);
  });
});

describe('a cloud connector', () => {
  it('attaches to the page a check needs and reports the vendor host', async () => {
    stub = await openStubCloud();
    const output = collector();
    const cloud = createCloudConnector({
      url: stub.url(),
      log: output.log,
      logError: output.logError,
    });

    const page = await cloud.connectToPage({
      pageHost: 'mail.google.com',
      noTargetReason: 'no-mail-target',
      log: output.log,
      logError: output.logError,
    });

    expect(page.transportError).toBeUndefined();
    expect(page.host).toBe(`127.0.0.1:${stub.port}`);
    page.ws.close();
    await cloud.close();
    expect(output.lines.join('\n')).toContain('✓ Attached to page at mail.google.com');
    expect(output.lines.join('\n')).not.toContain('test.account@example.com');
  });

  it('names what it did find by host when the page a check needs is not open', async () => {
    stub = await openStubCloud({
      pages: [
        calendarPage,
        { type: 'page', title: 'Sign in', url: 'https://accounts.google.com/x' },
      ],
    });
    const output = collector();
    const cloud = createCloudConnector({
      url: stub.url(),
      log: output.log,
      logError: output.logError,
    });

    const page = await cloud.connectToPage({
      pageHost: 'mail.google.com',
      noTargetReason: 'no-mail-target',
      log: output.log,
      logError: output.logError,
    });
    await cloud.close();

    expect(page.transportError).toBe('no-mail-target');
    const printed = output.lines.join('\n');
    expect(printed).toContain('No active mail.google.com target found');
    expect(printed).toContain('[page] calendar.google.com');
    expect(printed).toContain('[page] accounts.google.com');
    expect(printed).not.toContain('test.account@example.com');
    expect(printed).not.toContain('Sign in');
  });

  it('opens the two pages a fresh session lacks and waits for each to load', async () => {
    stub = await openStubCloud({ pages: [], readyStates: ['loading', 'interactive', 'complete'] });
    const output = collector();
    const cloud = createCloudConnector({
      url: stub.url(),
      log: output.log,
      logError: output.logError,
    });

    const opened = await cloud.openPages({
      pages: SIGNED_IN_PAGES,
      log: output.log,
      logError: output.logError,
    });
    await cloud.close();

    expect(opened).toEqual([
      { pageHost: 'calendar.google.com', created: true, loaded: true },
      { pageHost: 'mail.google.com', created: true, loaded: true },
    ]);
    expect(stub.clouds[0].created).toEqual([
      'https://calendar.google.com/',
      'https://mail.google.com/',
    ]);
    // The first page answers `loading` and `interactive` before `complete`, so it is asked three
    // times; the second says `complete` straight away.
    expect(stub.clouds[0].readyStatePolls).toBe(4);
    expect(output.lines.join('\n')).toContain('Opened calendar.google.com in the session');
    expect(output.lines.join('\n')).not.toContain('stub-token');
  });

  it('reuses a page the session already has rather than opening a second one', async () => {
    stub = await openStubCloud();
    const output = collector();
    const cloud = createCloudConnector({
      url: stub.url(),
      log: output.log,
      logError: output.logError,
    });

    const opened = await cloud.openPages({
      pages: SIGNED_IN_PAGES,
      log: output.log,
      logError: output.logError,
    });
    await cloud.close();

    expect(opened.every((entry) => entry.created === false && entry.loaded)).toBe(true);
    expect(stub.clouds[0].created).toEqual([]);
    expect(output.lines.join('\n')).toContain('calendar.google.com is already open in the session');
  });

  it('leaves a page that never finishes loading to the checks, and says so', async () => {
    stub = await openStubCloud({ pages: [], readyStates: ['loading'] });
    const output = collector();
    const cloud = createCloudConnector({
      url: stub.url(),
      loadTimeoutMs: 1,
      log: output.log,
      logError: output.logError,
    });

    const opened = await cloud.openPages({
      pages: SIGNED_IN_PAGES,
      log: output.log,
      logError: output.logError,
    });
    await cloud.close();

    expect(opened[0]).toMatchObject({ pageHost: 'calendar.google.com', loaded: false });
    expect(output.lines.join('\n')).toContain('did not finish loading');
  });

  it('tells a session the vendor ended from a socket that never opened', async () => {
    stub = await openStubCloud();
    const cloud = createCloudConnector({ url: stub.url() });
    const page = await cloud.connectToPage({
      pageHost: 'calendar.google.com',
      noTargetReason: 'no-calendar-target',
    });
    page.ws.close();
    expect(cloud.sessionEnded()).toBe(false);

    // Closing the stub's sockets is what the vendor does when the plan's session cap is reached.
    const { port } = stub;
    await stub.close();
    stub = undefined;
    expect(await waitUntil(() => cloud.sessionEnded())).toBe(true);

    const ended = await cloud.connectToPage({
      pageHost: 'calendar.google.com',
      noTargetReason: 'no-calendar-target',
    });
    expect(ended.transportError).toBe('cloud-session-closed');

    // A port nothing listens on is a socket that never opened: the token, or the network.
    const never = createCloudConnector({ url: `ws://127.0.0.1:${port}/stealth?token=t` });
    const unreachable = await never.connectToPage({
      pageHost: 'calendar.google.com',
      noTargetReason: 'no-calendar-target',
    });
    expect(unreachable.transportError).toBe('cdp-unreachable');
    expect(never.sessionEnded()).toBe(false);
  });
});
