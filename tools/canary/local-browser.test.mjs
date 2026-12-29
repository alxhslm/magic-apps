import { createServer } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { NEW_PAGE_PATH, listLocalPages, openLocalPage, openLocalPages } from './local-browser.mjs';

function collector() {
  const lines = [];
  const push = (...args) =>
    lines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  return { lines, log: push, logError: push };
}

const calendarPage = {
  type: 'page',
  title: 'Calendar test.account@example.com',
  url: 'https://calendar.google.com/calendar/u/0/r',
  webSocketDebuggerUrl: 'ws://canary-chromium.invalid:9222/devtools/page/stub-calendar',
};

const mailPage = {
  type: 'page',
  title: 'Inbox test.account@example.com - Gmail',
  url: 'https://mail.google.com/mail/u/0/#inbox',
  webSocketDebuggerUrl: 'ws://canary-chromium.invalid:9222/devtools/page/stub-mail',
};

const PAGES = ['https://calendar.google.com/', 'https://mail.google.com/'];

let stub;

afterEach(async () => {
  await stub?.close();
  stub = undefined;
});

/**
 * A local Chrome or Chromium, as far as the driver can see it: `/json/list` for its pages, a `PUT`
 * to `/json/new` that opens one, and a page socket per target that answers `document.readyState`.
 *
 * Every target reports `canary-chromium.invalid:9222`, a host that cannot resolve, so a page is
 * only ever reached through the socket the endpoint's host rewrites it to. `readyStates` answers
 * the load wait in order, repeating its last value.
 */
const openStubBrowser = async ({
  pages = [],
  readyStates = ['complete'],
  refuseNew = false,
} = {}) => {
  const opened = [...pages];
  const created = [];
  const newPageRequests = [];
  const polls = { count: 0 };
  const pendingReady = [...readyStates];

  const server = createServer((req, res) => {
    if (req.url === '/json/list') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(opened));
      return;
    }
    if (req.method === 'PUT' && req.url?.startsWith(`${NEW_PAGE_PATH}?`)) {
      const url = decodeURIComponent(req.url.slice(`${NEW_PAGE_PATH}?`.length));
      newPageRequests.push(url);
      if (refuseNew) {
        res.statusCode = 405;
        res.end();
        return;
      }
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

  const sockets = new WebSocketServer({ server });
  sockets.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const { id, params } = JSON.parse(raw.toString());
      if (params?.expression === 'document.readyState') {
        polls.count += 1;
        const value =
          pendingReady.length > 1 ? pendingReady.shift() : (pendingReady[0] ?? 'complete');
        socket.send(JSON.stringify({ id, result: { result: { value } } }));
        return;
      }
      socket.send(JSON.stringify({ id, result: {} }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    endpoint: `http://127.0.0.1:${server.address().port}`,
    created,
    newPageRequests,
    polls,
    close: () =>
      new Promise((resolve) => {
        for (const client of sockets.clients) client.terminate();
        sockets.close(() => server.close(resolve));
      }),
  };
};

describe('a local browser the driver opens pages in', () => {
  it('opens the pages the browser lacks in turn and waits for each to load', async () => {
    stub = await openStubBrowser({ readyStates: ['loading', 'interactive', 'complete'] });
    const output = collector();

    const opened = await openLocalPages({
      endpoint: stub.endpoint,
      pages: PAGES,
      log: output.log,
      logError: output.logError,
    });

    expect(opened).toEqual([
      { pageHost: 'calendar.google.com', created: true, loaded: true },
      { pageHost: 'mail.google.com', created: true, loaded: true },
    ]);
    expect(stub.created).toEqual(PAGES);
    // The first page answers `loading` and `interactive` before `complete`, so it is asked three
    // times; the second says `complete` straight away.
    expect(stub.polls.count).toBe(4);
    expect(output.lines.join('\n')).toContain(
      'Opened calendar.google.com in the browser and waited',
    );
    expect(output.lines.join('\n')).not.toContain('test.account@example.com');
  });

  it('reuses a page the browser already has open rather than opening a second one', async () => {
    stub = await openStubBrowser({ pages: [calendarPage, mailPage] });
    const output = collector();

    const opened = await openLocalPages({
      endpoint: stub.endpoint,
      pages: PAGES,
      log: output.log,
      logError: output.logError,
    });

    expect(opened).toEqual([
      { pageHost: 'calendar.google.com', created: false, loaded: true },
      { pageHost: 'mail.google.com', created: false, loaded: true },
    ]);
    expect(stub.newPageRequests).toEqual([]);
    expect(output.lines.join('\n')).toContain('calendar.google.com is already open in the browser');
  });

  it('leaves a page that never finishes loading to the checks, and says so', async () => {
    stub = await openStubBrowser({ readyStates: ['loading'] });
    const output = collector();

    const opened = await openLocalPages({
      endpoint: stub.endpoint,
      pages: PAGES,
      log: output.log,
      logError: output.logError,
      loadTimeoutMs: 1,
    });

    expect(opened[0]).toMatchObject({ pageHost: 'calendar.google.com', loaded: false });
    expect(output.lines.join('\n')).toContain('did not finish loading');
  });

  it('reports an endpoint that does not answer rather than claiming to have opened a page', async () => {
    stub = await openStubBrowser();
    const { endpoint } = stub;
    await stub.close();
    stub = undefined;
    const output = collector();

    const opened = await openLocalPages({
      endpoint,
      pages: PAGES,
      log: output.log,
      logError: output.logError,
    });

    expect(opened).toEqual([]);
    expect(output.lines.join('\n')).toContain("Cannot list the browser's pages");
  });

  it('reports a browser that refuses to open a page', async () => {
    stub = await openStubBrowser({ refuseNew: true });
    const output = collector();

    const opened = await openLocalPages({
      endpoint: stub.endpoint,
      pages: PAGES,
      log: output.log,
      logError: output.logError,
    });

    expect(opened).toEqual([{ pageHost: 'calendar.google.com', created: false, loaded: false }]);
    expect(output.lines.join('\n')).toContain('the browser answered /json/new with HTTP 405');
  });

  it('lists only the pages a check can attach to', async () => {
    stub = await openStubBrowser({
      pages: [calendarPage, { type: 'service_worker', url: 'https://calendar.google.com/sw.js' }],
    });

    const pages = await listLocalPages(stub.endpoint);

    expect(pages).toHaveLength(1);
    expect(pages[0].url).toContain('calendar.google.com');
  });

  it('opens one page and answers whether it loaded', async () => {
    stub = await openStubBrowser();

    const result = await openLocalPage(stub.endpoint, 'https://calendar.google.com/');

    expect(result).toEqual({ loaded: true });
    expect(stub.created).toEqual(['https://calendar.google.com/']);
  });
});
