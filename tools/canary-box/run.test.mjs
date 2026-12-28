import { Buffer } from 'node:buffer';
import { createServer } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { DISCOVERY_EXPRESSION } from '../canary/calendar-sync.mjs';
import { TASKS_DISCOVERY_EXPRESSION } from '../canary/calendar-tasks.mjs';
import { MAIN_FEED_KEY } from '../canary/gmail-categories.mjs';
import { DEFAULT_BASELINE_DIR } from '../canary/css-visual.mjs';
import {
  DEFAULT_ENDPOINT,
  combineResults,
  main,
  outcomeSummary,
  parseArgs,
  recordCssBaselines,
  reportOutcome,
  runLiveChecks,
  sharedAnswerTransport,
} from './run.mjs';

/**
 * The apps' modules are what the checks run, and a test run has no builds of them. What these
 * tests exercise is the driver's own side: the endpoint it opens, the checks it runs, the summary
 * it prints and the exit code it leaves with, so modules of the same shape stand in.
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

/** One standalone event, inside the window every check asks the feed for. */
const fetchedEvent = () => {
  const start = new Date(Date.now() + 3_600_000);
  return {
    id: 'evt-1',
    calendarIds: ['primary'],
    summary: 'Secret Title',
    startTime: start,
    endTime: new Date(start.getTime() + 3_600_000),
    isAllDay: false,
    attendees: [],
    eventType: 0,
    myResponseStatus: 'notInvited',
    reminders: 'unknown',
  };
};

const decoder = {
  IDX,
  RESPONSE_NEEDS_ACTION: 0,
  RESPONSE_DECLINED: 1,
  RESPONSE_TENTATIVE: 2,
  RESPONSE_ACCEPTED: 3,
  stripXssiGuard: (text) => text.replace(/^\)\]\}'\n\n?/, ''),
  parseTimestampTuple: (entry) =>
    Array.isArray(entry) && typeof entry[0] === 'number' ? { date: new Date(entry[0]) } : null,
  isUnauthenticatedResponse: (parsed) =>
    Array.isArray(parsed) && Array.isArray(parsed[0]) && parsed[0][0] === 'er',
  parsePrefetchEventRangeResponse: () => ({ events: [fetchedEvent()], calendars: [{}] }),
  parseSecondaryCalendarIds: () => ['sub-1@group.calendar.google.com'],
  unwrapRedirectors: (url) => url,
};

const namedError = (name) => Object.assign(new Error(name), { name });

/** A calendar poller of the same shape as Magical's: one secondary list, then the range. */
const calendarPoller = {
  classifyFailure: (err) =>
    err?.name === 'CalendarSessionExpiredError'
      ? 'signed-out'
      : err?.name === 'CalendarNetworkError'
        ? 'offline'
        : 'unreadable',
  CalendarPoller: class {
    constructor(options) {
      this.options = options;
    }

    async events() {
      const origin = `https://calendar.google.com/calendar/u/${this.options.accountIndex}`;
      const secondary = await this.options.fetchImpl(`${origin}/secondarycalendars`, {
        method: 'POST',
        headers: {},
        body: 'f.req=%5B%5D',
      });
      await secondary.text();

      const answer = await this.options.fetchImpl(`${origin}/sync.prefetcheventrange`, {
        method: 'POST',
        headers: {},
        body: rangeBodyOf(this.options.calendarIds),
      });
      if (answer.status === 401) throw namedError('CalendarSessionExpiredError');
      await answer.text();
      if (!answer.ok) throw namedError('CalendarDecodeError');
      return [fetchedEvent()];
    }
  },
};

/** The body Magical's poller builds, so the driver's run reads back a body of the app's shape. */
function rangeBodyOf(calendarIds) {
  const payload = [
    [
      calendarIds,
      [null, null, 20458, 20472],
      [null, 3, 'calendar.web_20260909.10_p0'],
      [null, 1, 1, 1, 1, null, 1, 0],
    ],
  ];
  return `f.req=${encodeURIComponent(JSON.stringify(payload))}`;
}

const recurrence = { expandRecurringEvents: (events) => events };

const links = {
  extractEid: () => undefined,
  isWellFormedEid: () => false,
};

/** Task rows as Magical's decoder hands them back, so the canary reads their shapes. */
const taskEntry = (calendarEventId) => ({
  taskId: 'task-1',
  title: 'Secret Task Title',
  calendarEventId,
  startTime: new Date('2026-01-06T09:00:00Z'),
  isAllDay: false,
  completed: false,
  completedAt: null,
});

const tasks = {
  TasksPoller: class {
    constructor(options) {
      this.options = options;
    }

    async fetchTasks() {
      const sapisid = await this.options.getSapisidImpl();
      if (!sapisid) throw namedError('TasksSessionExpiredError');
      const headers = {
        'Content-Type': 'application/json+protobuf',
        Authorization: 'SAPISIDHASH 1_abc_u',
        'X-User-Agent': 'grpc-web-javascript/0.1',
        'X-Goog-AuthUser': '0',
        Origin: 'https://calendar.google.com',
      };
      if (this.options.apiKey) headers['X-Goog-Api-Key'] = this.options.apiKey;
      const answer = await this.options.fetchImpl(
        'https://tasks-pa.clients6.google.com/$rpc/google.internal.tasks.v1.TasksApiService/Sync',
        { method: 'POST', headers, body: '[]' },
      );
      await answer.text();
      return {
        tasks: new Map(),
        tasksById: new Map([['task-1', taskEntry('evt-1')]]),
        occurrences: [],
      };
    }
  },
};

const ATOM_ID = '1873497444986126337';
const toGmailUrlId = (messageId) =>
  /^\d{17,}$/.test(messageId) ? BigInt(messageId).toString(16) : messageId;

const CATEGORY_FEED_PATHS = {
  updates: '^smartlabel_notification',
  social: '^smartlabel_social',
  promotions: '^smartlabel_promo',
  forums: '^smartlabel_group',
};
const CATEGORIES = Object.keys(CATEGORY_FEED_PATHS);

const atomEntry = () => ({
  id: ATOM_ID,
  threadId: toGmailUrlId(ATOM_ID),
  from: 'Secret Sender <sender@example.com>',
  subject: 'Secret Subject',
  snippet: 'Secret snippet',
  link: `https://mail.google.com/mail?account_id=1&message_id=${ATOM_ID}&view=conv`,
  issued: '2026-01-05T09:00:00Z',
  modified: '2026-01-05T09:00:01Z',
});

const poller = {
  // The Atom feed is XML and the category answers carry JSON, so one stub reads both.
  parseAtomXml: (text) =>
    typeof text === 'string' && text.startsWith('{')
      ? JSON.parse(text)
      : {
          fullCount: 1,
          feedModified: '2026-01-05T09:00:00Z',
          entries: [atomEntry()],
        },
  toGmailUrlId,
  messageArrivedAt: (message) => Date.parse(message.issued),
  LOOKUP_CATEGORIES: CATEGORIES,
  categoryFeedUrl: (category) =>
    `https://mail.google.com/mail/feed/atom/${encodeURIComponent(CATEGORY_FEED_PATHS[category])}`,
  resolveMessageCategory: (id, idsByCategory) => {
    for (const category of CATEGORIES) {
      if (idsByCategory.get(category)?.has(id)) return category;
    }
    return 'primary';
  },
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

/** What the mail page answers when it is asked for the main feed and every category sub-feed. */
const categoryAnswers = () => {
  const answers = {
    [MAIN_FEED_KEY]: {
      ok: true,
      status: 200,
      text: JSON.stringify({ fullCount: 1, entries: [atomEntry()] }),
    },
  };
  for (const category of CATEGORIES) {
    answers[category] = {
      ok: true,
      status: 200,
      text: JSON.stringify({ fullCount: 0, entries: [] }),
    };
  }
  return answers;
};

/** The pieces of the two production stylesheets a stub build hands the CSS checks. */
const RESTORE =
  'saturate(0.909091) contrast(1.176471) brightness(0.833333) hue-rotate(180deg) invert(1)';
const DARK_PAGE_FILTER =
  'invert(1) hue-rotate(180deg) brightness(1.2) contrast(0.85) saturate(1.1)';
const CROP_RECT = { x: 0, y: 0, width: 100, height: 40 };
const STUB_PNG = Buffer.from('stub-crop-bytes');

const magimailCss = {
  RESTORE_FILTER: RESTORE,
  composeGmailCss: (options = {}) => `/* mail ${JSON.stringify(options)} */`,
  getSubframeDarkModeCss: () => `/* subframe dark ${RESTORE} */`,
  getSubframeLightModeCss: () => '/* subframe light */',
};

const magicalCss = {
  getCalendarCss: (options = {}) => `/* calendar ${JSON.stringify(options)} */`,
};

/** One style entry per property, the way the page answers a probe. */
const styleOf = (properties) => ({ count: 1, styles: [properties] });
const manyOf = (properties, count = 2) => ({
  count,
  styles: Array.from({ length: count }, () => properties),
});
const transparent = { 'background-color': 'rgba(0, 0, 0, 0)' };

/** What the real pages answer for each probe set a CSS check reads. */
const CSS_MEASUREMENTS = {
  mailBase: {
    html: styleOf({ ...transparent, filter: 'none', 'color-scheme': 'light' }),
    body: styleOf(transparent),
    loading: styleOf(transparent),
    navigation: styleOf({ ...transparent, display: 'flex' }),
    banner: styleOf({ ...transparent, display: 'block' }),
    bannerRows: manyOf(transparent, 2),
    companion: styleOf(transparent),
    companionLists: styleOf(transparent),
    companionTabs: manyOf(transparent, 2),
    decoration: styleOf(transparent),
    main: styleOf({ display: 'block' }),
    rows: manyOf({ display: 'flex' }, 6),
    launcher: styleOf({ display: 'none' }),
    chromeBanners: { count: 0, styles: [] },
    dialogs: { count: 0, styles: [] },
    quickSettings: { count: 0, styles: [] },
    openCompanion: { count: 0, styles: [] },
    scrollbar: styleOf({ width: '8px' }),
    scrollbarTrack: styleOf(transparent),
    scrollbarThumb: styleOf({ 'background-color': 'rgba(128, 128, 128, 0.3)' }),
    lockupAnchor: styleOf({ rect: CROP_RECT }),
  },
  mailDark: {
    root: styleOf({ 'color-scheme': 'dark' }),
    html: styleOf({ filter: DARK_PAGE_FILTER, 'color-scheme': 'dark' }),
    body: styleOf({ filter: 'none' }),
    imgs: {
      count: 2,
      styles: [
        { filter: RESTORE, matches: false },
        { filter: 'none', matches: true },
      ],
    },
    videosCanvases: { count: 0, styles: [] },
    monochromeSvgs: manyOf({ filter: 'none' }, 2),
    cleardots: styleOf({ filter: 'none' }),
    tabIcons: styleOf({ filter: RESTORE }),
    addonTabIcons: styleOf({ filter: 'none' }),
    companionTabs: manyOf({ display: 'flex' }, 2),
    navText: manyOf({ color: 'rgb(26, 26, 26)' }, 2),
    headerText: manyOf({ color: 'rgb(26, 26, 26)' }, 2),
    headerSvgs: styleOf({ filter: 'none' }),
    navSvgs: { count: 0, styles: [] },
    geminiWrap: { count: 0, styles: [] },
    gemini: { count: 0, styles: [] },
    geminiSvg: { count: 0, styles: [] },
    lockupImg: styleOf({ 'clip-path': 'inset(0px 63% 0px 0px)', filter: RESTORE }),
    lockupAnchor: styleOf({ position: 'relative', rect: CROP_RECT }),
    lockupOverlay: styleOf({
      content: '""',
      position: 'absolute',
      'clip-path': 'inset(0px 0px 0px 37%)',
      filter: 'none',
      'background-image':
        'url("https://ssl.gstatic.com/ui/v1/icons/mail/rfr/logo_gmail_lockup_default_1x_r7.png")',
    }),
    rail: styleOf({ rect: { x: 0, y: 64, width: 56, height: 600 } }),
  },
  mailLight: {
    root: styleOf({ 'color-scheme': 'light' }),
    html: styleOf({ filter: 'none' }),
    imgs: manyOf({ filter: 'none' }, 2),
    headerSvgs: styleOf({ filter: 'none' }),
    tabIcons: manyOf({ filter: 'none' }, 2),
    lockupImg: styleOf({ 'clip-path': 'none', filter: 'none' }),
    lockupOverlay: styleOf({ content: 'none' }),
    navText: manyOf({ color: 'rgb(32, 33, 36)', 'parent-color': 'rgb(32, 33, 36)' }, 2),
    headerText: manyOf({ color: 'rgb(31, 31, 31)', 'parent-color': 'rgb(31, 31, 31)' }, 2),
    companion: styleOf({ display: 'none' }),
    companionWrappers: styleOf({ display: 'none' }),
    panelToggles: styleOf({ display: 'none' }),
    companionWithFrame: { count: 0, styles: [] },
    main: styleOf({ display: 'block' }),
  },
  subframeDark: {
    backgrounds: manyOf({ filter: RESTORE }, 2),
    imgs: { count: 0, styles: [] },
    monochromeSvgs: manyOf({ filter: 'none' }, 2),
  },
  subframeLight: {
    backgrounds: manyOf({ filter: 'none' }, 2),
    imgs: { count: 0, styles: [] },
    monochromeSvgs: manyOf({ filter: 'none' }, 2),
  },
  magicalBase: {
    banner: styleOf({ display: 'block' }),
    main: styleOf({ display: 'block' }),
    grids: { count: 2, styles: [{ display: 'table' }, { display: 'flex' }] },
    launcher: styleOf({ display: 'none' }),
    chromeAlerts: { count: 0, styles: [] },
    appDialogs: { count: 0, styles: [] },
    bannerDivs: manyOf({ 'min-width': '0px', 'max-width': '100%' }, 2),
    firstChildren: manyOf({ 'flex-grow': '0' }, 2),
    middle: styleOf({ 'min-width': '0px', flex: '1 1 auto', display: 'flex' }),
    navCluster: styleOf({
      'min-width': '0px',
      flex: '0 1 auto',
      display: 'flex',
      overflow: 'hidden',
    }),
    todayGroup: styleOf({ 'flex-shrink': '0', rect: CROP_RECT }),
    dateHeading: styleOf({
      'min-width': '0px',
      flex: '0 1 auto',
      overflow: 'hidden',
      rect: { x: 0, y: 10, width: 200, height: 44 },
    }),
    dateParts: manyOf({
      'max-width': '100%',
      overflow: 'hidden',
      'text-overflow': 'ellipsis',
      'white-space': 'nowrap',
    }),
    tools: styleOf({ 'flex-shrink': '0' }),
    lastChildren: manyOf({ 'flex-shrink': '0', 'padding-right': '16px' }, 2),
    search: styleOf({ 'min-width': '0px', 'flex-shrink': '1' }),
    formSearch: styleOf({ 'min-width': '0px', 'flex-shrink': '1' }),
  },
  magicalNarrow: {
    main: styleOf({ display: 'block' }),
    grids: { count: 2, styles: [{ display: 'table' }, { display: 'flex' }] },
    banner: styleOf({ display: 'block' }),
    dateHeading: styleOf({ overflow: 'hidden', rect: { x: 0, y: 10, width: 120, height: 44 } }),
    dateParts: manyOf({
      'max-width': '100%',
      overflow: 'hidden',
      'text-overflow': 'ellipsis',
      'white-space': 'nowrap',
    }),
    sidePanel: manyOf({ display: 'none' }, 3),
    sidePanelFrame: { count: 0, styles: [] },
    tasksSwitcher: styleOf({ display: 'none' }),
    tablist: styleOf({ display: 'block' }),
  },
  magicalDark: {
    canvas: styleOf({ 'background-color': 'rgb(255, 255, 255)' }),
    html: styleOf({ filter: 'none' }),
    body: styleOf({ filter: 'none' }),
    dialogs: { count: 0, styles: [] },
    menus: { count: 0, styles: [] },
    listboxes: styleOf({ 'background-color': 'rgb(255, 255, 255)' }),
    settings: { count: 0, styles: [] },
    sidePanel: { count: 0, styles: [] },
    selectedTasksTab: { count: 0, styles: [] },
    editorTitle: { count: 0, styles: [] },
    editorHeaderRows: { count: 0, styles: [] },
  },
};

/** Reads the probe list out of a measure expression, the way the page would. */
function probesOf(expression) {
  const match = /const probes = (\[[\s\S]*?\]);\n {2}const out = \{\};/.exec(expression);
  return match ? JSON.parse(match[1]) : [];
}

/** Picks the measurement fixture for the probe set a CSS check just sent. */
function cssMeasurement(probes, lastSheet) {
  const keys = new Set(probes.map((probe) => probe.key));
  let fixture;
  if (keys.has('decoration')) fixture = CSS_MEASUREMENTS.mailBase;
  else if (keys.has('companionWrappers')) fixture = CSS_MEASUREMENTS.mailLight;
  else if (keys.has('backgrounds')) {
    fixture = lastSheet.includes('hue-rotate(180deg)')
      ? CSS_MEASUREMENTS.subframeDark
      : CSS_MEASUREMENTS.subframeLight;
  } else if (keys.has('monochromeSvgs')) fixture = CSS_MEASUREMENTS.mailDark;
  else if (keys.has('bannerDivs')) fixture = CSS_MEASUREMENTS.magicalBase;
  else if (keys.has('tasksSwitcher')) fixture = CSS_MEASUREMENTS.magicalNarrow;
  else if (keys.has('listboxes')) fixture = CSS_MEASUREMENTS.magicalDark;
  else fixture = {};
  const out = {};
  for (const probe of probes) {
    out[probe.key] = fixture[probe.key] ?? { count: 0, styles: [] };
  }
  return out;
}

/** A temporary baseline directory, optionally seeded with the stub's crop as each baseline. */
function tempBaselineDir({ seed = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'canary-css-baseline-'));
  if (seed) {
    for (const name of [
      'magimail-lockup-light',
      'magimail-lockup-dark',
      'magimail-rail-dark',
      'magical-today-controls',
    ]) {
      fs.writeFileSync(path.join(dir, `${name}.png`), STUB_PNG);
    }
  }
  return dir;
}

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
  calendarAnswer = { ok: true, status: 200, text: ')]}\n\n[]', headers: {} },
  tasksAnswer = { ok: true, status: 200, text: ')]}\n\n[]', headers: {} },
  withSockets = true,
} = {}) => {
  const evaluations = [];
  let connections = 0;
  let bringToFront = 0;
  let lastSheet = '';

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
      const { id, method, params } = JSON.parse(raw.toString());
      if (method !== 'Runtime.evaluate') {
        if (method === 'Storage.getCookies') {
          socket.send(
            JSON.stringify({
              id,
              result: { cookies: [{ name: 'SAPISID', value: 'stub-sapisid-cookie' }] },
            }),
          );
        } else if (method === 'Page.getFrameTree') {
          socket.send(
            JSON.stringify({
              id,
              result: {
                frameTree: {
                  frame: { id: 'main', url: 'https://example.invalid/' },
                  childFrames: [
                    { frame: { id: 'frame-1', url: 'https://ogs.google.com/u/0/widget/app' } },
                  ],
                },
              },
            }),
          );
        } else if (method === 'Page.createIsolatedWorld') {
          socket.send(JSON.stringify({ id, result: { executionContextId: 5 } }));
        } else if (method === 'Page.captureScreenshot') {
          socket.send(JSON.stringify({ id, result: { data: STUB_PNG.toString('base64') } }));
        } else {
          if (method === 'Page.bringToFront') bringToFront += 1;
          socket.send(JSON.stringify({ id, result: {} }));
        }
        return;
      }
      evaluations.push(params.expression);
      const expression = params.expression;
      let value;
      if (expression === 'document.visibilityState') {
        value = 'visible';
      } else if (expression.includes('canary-css-apply')) {
        lastSheet = expression;
        value = 26;
      } else if (expression.includes('canary-css-clear')) {
        value = true;
      } else if (expression.includes('canary-css-measure')) {
        value = cssMeasurement(probesOf(expression), lastSheet);
      } else if (expression.includes('canary-css-subframe-count')) {
        value = 3;
      } else if (expression.includes('canary-css-ads')) {
        value = {
          count: 2,
          rows: [
            { ad: false, display: 'flex' },
            { ad: true, display: 'none' },
          ],
        };
      } else if (expression === DISCOVERY_EXPRESSION) {
        value = { calendarCount: 1, ids: ['primary'], accountIndex: '0' };
      } else if (expression === TASKS_DISCOVERY_EXPRESSION) {
        value = { gaiaId: '123456789012345678901', apiKey: `AIza${'k'.repeat(35)}` };
      } else if (expression.includes('smartlabel')) {
        value = categoryAnswers();
      } else if (expression.includes('/mail/feed/atom')) {
        value = atomAnswer;
      } else if (expression.includes('"https://tasks-pa.clients6.google.com')) {
        value = tasksAnswer;
      } else if (expression.includes('"https://calendar.google.com')) {
        value = calendarAnswer;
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
    bringToFront: () => bringToFront,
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
      cssBaselineDir: DEFAULT_BASELINE_DIR,
      recordCssBaseline: false,
      adoptCssBaseline: false,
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
      cssBaselineDir: DEFAULT_BASELINE_DIR,
      recordCssBaseline: false,
      adoptCssBaseline: false,
      help: false,
    });
  });

  it('reads the CSS baseline directory and the record and adopt switches', () => {
    expect(
      parseArgs([
        '--css-baseline-dir',
        '/srv/canary/css',
        '--record-css-baseline',
        '--adopt-css-baseline',
      ]),
    ).toEqual({
      endpoint: DEFAULT_ENDPOINT,
      allowRemoteEndpoint: false,
      targetMatch: '',
      rangeDays: 14,
      cssBaselineDir: '/srv/canary/css',
      recordCssBaseline: true,
      adoptCssBaseline: true,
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
      cssBaselineDir: DEFAULT_BASELINE_DIR,
      recordCssBaseline: false,
      adoptCssBaseline: false,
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
    [['--css-baseline-dir'], /needs a value/],
    [['--adopt-css-baseline'], /--record-css-baseline/],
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
    expect(output.lines.join('\n')).toContain('injected-stylesheet checks');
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

describe('sharing one read of a feed', () => {
  it('asks once however many checks read that feed', async () => {
    const asked = [];
    const transport = sharedAnswerTransport(async (request) => {
      asked.push(request.rangeDays);
      return { ok: true, status: 200, text: 'ANSWER' };
    });

    const first = await transport({ rangeDays: 14 });
    const second = await transport({ rangeDays: 30 });

    expect(asked).toEqual([14]);
    expect(second).toBe(first);
  });
});

describe('summarising an outcome', () => {
  const checksOf = (statuses) => statuses.map((status) => ({ name: 'x', status, detail: '' }));

  it('reports how many checks every check ran and skipped in a pass', () => {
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
    expect(summary.lines).toContain('✓ Live canary checks passed: 6 checks, 3 skipped (exit 0).');
    // Each check gets its own line, so a skip can be traced to the feed that earned it.
    expect(summary.lines).toContain('  calendar-sync: 4 checks, 2 skipped');
    expect(summary.lines).toContain('  gmail-atom: 2 checks, 1 skipped');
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

    expect(passed.lines.join('\n')).toContain('Live canary checks passed');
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

    expect(lines).toContain('Live canary checks failed (exit 1)');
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

  it('names what an account Google refused or rate-limited needs, rather than reading as drift', () => {
    const refused = outcomeSummary({
      exitCode: 2,
      results: [{ name: 'calendar-poller', exitCode: 2, reason: 'restricted', checks: [] }],
    }).lines.join('\n');
    const limited = outcomeSummary({
      exitCode: 2,
      results: [{ name: 'calendar-tasks', exitCode: 2, reason: 'rate-limited', checks: [] }],
    }).lines.join('\n');
    const transport = outcomeSummary({
      exitCode: 2,
      results: [{ name: 'calendar-tasks', exitCode: 2, reason: 'transport-error', checks: [] }],
    }).lines.join('\n');

    expect(refused).toContain('Google refused the request for this account');
    expect(limited).toContain('rate-limited the request (HTTP 429)');
    expect(transport).toContain('never reached Google');
  });
});

/** The app modules every run hands in, so a test names only what it stubs differently. */
const appModules = (overrides = {}) => ({
  decoder,
  poller,
  calendarPoller,
  recurrence,
  links,
  tasks,
  magimailCss,
  magicalCss,
  ...overrides,
});

describe('running against a stub CDP endpoint', () => {
  it('rewrites the reported socket host and reports every check passing', async () => {
    stub = await openStubCdp();
    const output = collector();

    const result = await runLiveChecks({
      endpoint: stub.endpoint,
      cssBaselineDir: tempBaselineDir(),
      ...appModules(),
      log: output.log,
      logError: output.logError,
    });

    expect(result.exitCode).toBe(0);
    expect(result.reason).toBe('passed');
    // One attach per page: the sync feed's three checks share one read, the poller, Tasks and
    // Calendar stylesheet checks share one connection to the calendar page, and the Gmail
    // stylesheet check has one of its own on the mail page.
    expect(stub.connections()).toBe(5);
    expect(result.results.map((check) => check.name)).toEqual([
      'calendar-sync',
      'calendar-poller',
      'calendar-recurrence',
      'calendar-invites',
      'calendar-tasks',
      'gmail-atom',
      'gmail-categories',
      'magimail-css',
      'magical-css',
    ]);
    expect(result.results.every((check) => check.exitCode === 0)).toBe(true);
    const printed = output.lines.join('\n');
    expect(printed).toContain('Live canary checks passed');
    for (const name of result.results.map((check) => check.name)) {
      expect(printed).toContain(`  ${name}:`);
    }
    expect(printed).not.toContain('canary-chromium.invalid');
    expect(printed).not.toContain('Secret Title');
    expect(printed).not.toContain('Secret Subject');
    expect(printed).not.toContain('guest@example.com');
    expect(printed).not.toContain('sender@example.com');
    expect(printed).not.toContain('secret-code');
    expect(printed).not.toContain('burner@example.com');
    expect(printed).not.toContain('stub-sapisid-cookie');
    expect(printed).not.toContain(`AIza${'k'.repeat(35)}`);
    expect(printed).not.toContain('Secret Task Title');
  });

  it('reports a 401 from the calendar page as an expired session and exits 2', async () => {
    stub = await openStubCdp({ fetchAnswer: { ok: false, status: 401, text: '' } });
    const output = collector();

    const result = await runLiveChecks({
      endpoint: stub.endpoint,
      cssBaselineDir: tempBaselineDir(),
      ...appModules(),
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
      cssBaselineDir: tempBaselineDir(),
      ...appModules(),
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
      cssBaselineDir: tempBaselineDir(),
      ...appModules(),
      log: output.log,
      logError: output.logError,
    });

    expect(result.exitCode).toBe(1);
    expect(result.reason).toBe('http-error');
    expect(output.lines.join('\n')).toContain('Live canary checks failed (exit 1)');
    expect(output.lines.join('\n')).toContain('gmail-atom did not run');
  });

  it('reports a mail page that is not open as a run that was not judged', async () => {
    stub = await openStubCdp({ targets: [calendarTarget] });
    const output = collector();

    const result = await runLiveChecks({
      endpoint: stub.endpoint,
      cssBaselineDir: tempBaselineDir(),
      ...appModules(),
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
      cssBaselineDir: tempBaselineDir(),
      ...appModules(),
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
      cssBaselineDir: tempBaselineDir(),
      ...appModules(),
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
      cssBaselineDir: tempBaselineDir(),
      ...appModules(),
      log: output.log,
      logError: output.logError,
    });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('cdp-socket');
    expect(output.lines.join('\n')).toContain('never opened or stopped answering');
    expect(output.lines.join('\n')).not.toContain('CANARY FAILED');
  });
});

describe('the CSS visual checks', () => {
  it('reports a missing baseline as not judged rather than drift or a pass', async () => {
    stub = await openStubCdp();
    const dir = tempBaselineDir({ seed: false });
    const output = collector();

    const result = await runLiveChecks({
      endpoint: stub.endpoint,
      cssBaselineDir: dir,
      ...appModules(),
      log: output.log,
      logError: output.logError,
    });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('baseline-missing');
    const printed = output.lines.join('\n');
    expect(printed).toContain('no CSS visual baseline is recorded');
    expect(printed).toContain('--record-css-baseline');
    // The rule rows still ran and passed; only the crop has nothing to compare against.
    const css = result.results.find((entry) => entry.name === 'magimail-css');
    expect(css.exitCode).toBe(2);
    expect(css.checks.some((check) => check.status === 'pass')).toBe(true);
    expect(css.checks.some((check) => check.status === 'fail')).toBe(false);
  });

  it('reports a baseline that differs as drift and writes the fresh crop beside it', async () => {
    stub = await openStubCdp();
    const dir = tempBaselineDir({ seed: false });
    fs.writeFileSync(path.join(dir, 'magimail-lockup-dark.png'), Buffer.from('older-render'));
    for (const name of ['magimail-lockup-light', 'magimail-rail-dark', 'magical-today-controls']) {
      fs.writeFileSync(path.join(dir, `${name}.png`), STUB_PNG);
    }
    const output = collector();

    const result = await runLiveChecks({
      endpoint: stub.endpoint,
      cssBaselineDir: dir,
      writeCurrent: (file, buffer) => fs.writeFileSync(file, buffer),
      ...appModules(),
      log: output.log,
      logError: output.logError,
    });

    expect(result.exitCode).toBe(1);
    expect(result.reason).toBe('drift');
    const printed = output.lines.join('\n');
    expect(printed).toContain('magimail-css drifted');
    expect(printed).toContain('apps/magimail/src/css.ts');
    const now = path.join(dir, 'magimail-lockup-dark.now.png');
    expect(fs.existsSync(now)).toBe(true);
    // The check never replaces the baseline it compared against.
    expect(fs.readFileSync(path.join(dir, 'magimail-lockup-dark.png'), 'utf8')).toBe(
      'older-render',
    );
  });

  it('puts the page that was in front back after the CSS checks move it', async () => {
    stub = await openStubCdp();
    const output = collector();

    await runLiveChecks({
      endpoint: stub.endpoint,
      cssBaselineDir: tempBaselineDir(),
      ...appModules(),
      log: output.log,
      logError: output.logError,
    });

    // One bringToFront per check, and one more to put the originally visible page back.
    expect(stub.bringToFront()).toBe(3);
  });
});

describe('recording CSS baselines', () => {
  it('records the crops when there is no baseline and writes the note beside them', async () => {
    stub = await openStubCdp();
    const dir = tempBaselineDir({ seed: false });
    const output = collector();

    const result = await recordCssBaselines({
      endpoint: stub.endpoint,
      baselineDir: dir,
      magimailCss,
      magicalCss,
      log: output.log,
      logError: output.logError,
    });

    expect(result.exitCode).toBe(0);
    for (const name of [
      'magimail-lockup-light',
      'magimail-lockup-dark',
      'magimail-rail-dark',
      'magical-today-controls',
    ]) {
      expect(fs.readFileSync(path.join(dir, `${name}.png`))).toEqual(STUB_PNG);
    }
    const note = fs.readFileSync(path.join(dir, 'RECORDED'), 'utf8');
    expect(note).toContain('magimail-lockup-dark.png');
    expect(note).toContain('magical-today-controls.png');
    expect(output.lines.join('\n')).toContain('Look at every image once');
    // The images themselves are never printed, and nothing about the account is noted.
    expect(output.lines.join('\n')).not.toContain(STUB_PNG.toString('base64'));
    expect(output.lines.join('\n')).not.toContain('burner@example.com');
  });

  it('refuses to replace an existing baseline unless it is adopted', async () => {
    stub = await openStubCdp();
    const dir = tempBaselineDir();
    fs.writeFileSync(path.join(dir, 'magimail-lockup-dark.png'), Buffer.from('older-render'));
    const refused = collector();

    const result = await recordCssBaselines({
      endpoint: stub.endpoint,
      baselineDir: dir,
      magimailCss,
      magicalCss,
      log: refused.log,
      logError: refused.logError,
    });

    expect(result.exitCode).toBe(1);
    expect(refused.lines.join('\n')).toContain('--adopt-css-baseline');
    expect(fs.readFileSync(path.join(dir, 'magimail-lockup-dark.png'), 'utf8')).toBe(
      'older-render',
    );

    const adopted = collector();
    const second = await recordCssBaselines({
      endpoint: stub.endpoint,
      baselineDir: dir,
      adopt: true,
      magimailCss,
      magicalCss,
      log: adopted.log,
      logError: adopted.logError,
    });

    expect(second.exitCode).toBe(0);
    expect(fs.readFileSync(path.join(dir, 'magimail-lockup-dark.png'))).toEqual(STUB_PNG);
  });
});
