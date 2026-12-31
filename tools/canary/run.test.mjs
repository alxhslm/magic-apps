import { Buffer } from 'node:buffer';
import { createServer } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { DISCOVERY_EXPRESSION } from './checks/calendar-sync.mjs';
import { TASKS_DISCOVERY_EXPRESSION } from './checks/calendar-tasks.mjs';
import { MAIN_FEED_KEY } from './checks/gmail-categories.mjs';
import { DEFAULT_BASELINE_DIR } from './checks/css-visual.mjs';
import {
  DEFAULT_ENDPOINT,
  SIGNED_IN_PAGES,
  combineResults,
  main,
  outcomeSummary,
  parseArgs,
  recordCssBaselines,
  reportOutcome,
  runLiveChecks,
  sharedAnswerTransport,
} from './run.mjs';
import {
  BROWSERLESS_INTEGRATION_ENV,
  BROWSERLESS_TOKEN_ENV,
  CANARY_OP_ITEM_ENV,
  createCloudConnector,
} from './browserless/browserless.mjs';
import { openLocalPages } from './local-browser.mjs';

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
 * One page command's answer, shared by the local and the cloud stub.
 *
 * Both browsers answer a page the same way, since what a check asks of CDP does not depend on
 * where the browser runs: the checks' own evaluations, plus the few page commands the stylesheet
 * checks and the Tasks check make. `send` attaches whatever identifies the page on that socket.
 */
function pageReply({ method, params = {} }, { answers, state, send }) {
  if (method !== 'Runtime.evaluate') {
    if (method === 'Storage.getCookies') {
      send({
        cookies: [{ name: 'SAPISID', value: 'stub-sapisid-cookie' }],
      });
    } else if (method === 'Page.getFrameTree') {
      send({
        frameTree: {
          frame: { id: 'main', url: 'https://example.invalid/' },
          childFrames: [{ frame: { id: 'frame-1', url: 'https://ogs.google.com/u/0/widget/app' } }],
        },
      });
    } else if (method === 'Page.createIsolatedWorld') {
      send({ executionContextId: 5 });
    } else if (method === 'Page.captureScreenshot') {
      send({ data: STUB_PNG.toString('base64') });
    } else {
      if (method === 'Page.bringToFront') state.bringToFront += 1;
      send({});
    }
    return;
  }

  const expression = params.expression;
  state.evaluations.push(expression);
  if (expression === 'document.readyState') {
    const value =
      state.pendingReady.length > 1
        ? state.pendingReady.shift()
        : (state.pendingReady[0] ?? 'complete');
    send({ result: { value } });
    return;
  }

  let value;
  if (expression === 'document.visibilityState') {
    value = 'visible';
  } else if (expression.includes('canary-css-apply')) {
    state.lastSheet = expression;
    value = 26;
  } else if (expression.includes('canary-css-clear')) {
    value = true;
  } else if (expression.includes('canary-css-measure')) {
    value = cssMeasurement(probesOf(expression), state.lastSheet);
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
    value = answers.atomAnswer;
  } else if (expression.includes('"https://tasks-pa.clients6.google.com')) {
    value = answers.tasksAnswer;
  } else if (expression.includes('"https://calendar.google.com')) {
    value = answers.calendarAnswer;
  } else {
    value = answers.fetchAnswer;
  }
  send({ result: { value } });
}

/** The answers a stub browser gives, with the defaults every check passes against. */
const stubAnswers = ({
  fetchAnswer = { ok: true, status: 200, text: wire(feedPayload([liveTuple()])) },
  atomAnswer = { ok: true, status: 200, text: '<feed><fullcount>2</fullcount></feed>' },
  calendarAnswer = { ok: true, status: 200, text: ')]}\n\n[]', headers: {} },
  tasksAnswer = { ok: true, status: 200, text: ')]}\n\n[]', headers: {} },
} = {}) => ({ fetchAnswer, atomAnswer, calendarAnswer, tasksAnswer });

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
  withSockets = true,
  readyStates = ['complete'],
  ...overrides
} = {}) => {
  const answers = stubAnswers(overrides);
  const state = {
    evaluations: [],
    bringToFront: 0,
    lastSheet: '',
    pendingReady: [...readyStates],
  };
  const created = [];
  const opened = [...targets];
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
      const message = JSON.parse(raw.toString());
      pageReply(message, {
        answers,
        state,
        send: (result) => socket.send(JSON.stringify({ id: message.id, result })),
      });
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}`;

  return {
    endpoint,
    evaluations: state.evaluations,
    created,
    connections: () => connections,
    bringToFront: () => state.bringToFront,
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
  refuse = false,
  ...overrides
} = {}) => {
  const answers = stubAnswers(overrides);
  const clouds = [];
  const state = {
    evaluations: [],
    bringToFront: 0,
    lastSheet: '',
    pendingReady: [...readyStates],
  };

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

    socket.on('message', (raw) => {
      const { id, method, params = {}, sessionId } = JSON.parse(raw.toString());
      cloud.commands.push(sessionId ? `${method}:${sessionId}` : method);
      const reply = (result, session) => {
        socket.send(JSON.stringify({ id, ...(session ? { sessionId: session } : {}), result }));
      };

      if (sessionId) {
        pageReply(
          { id, method, params },
          { answers, state, send: (result) => reply(result, sessionId) },
        );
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
    evaluations: state.evaluations,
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
  it('defaults to a local browser on the usual debug port', () => {
    expect(parseArgs([])).toEqual({
      endpoint: DEFAULT_ENDPOINT,
      allowRemoteEndpoint: false,
      cloud: false,
      cloudIntegration: '',
      opItem: '',
      openPages: false,
      skipCss: false,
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
      cloud: false,
      cloudIntegration: '',
      opItem: '',
      openPages: false,
      skipCss: false,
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
      cloud: false,
      cloudIntegration: '',
      opItem: '',
      openPages: false,
      skipCss: false,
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
      cloud: false,
      cloudIntegration: '',
      opItem: '',
      openPages: false,
      skipCss: false,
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
    [['--cloud', '--endpoint', 'http://127.0.0.1:9222'], /--endpoint names a CDP endpoint/],
    [['--cloud', '--allow-remote-endpoint'], /--allow-remote-endpoint is for a CDP endpoint/],
    [['--cloud-integration', 'op_int_1'], /pass --cloud/],
    [['--op-item', 'Vault/Item'], /pass --cloud/],
    [['--record-css-baseline', '--skip-css'], /--skip-css skips/],
    [['--cloud', '--record-css-baseline'], /writes to this machine/],
  ])('refuses what it would have to guess at: %j', (argv, message) => {
    expect(() => parseArgs(argv)).toThrow(message);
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

  it('takes --open-pages on the local path too, since a local browser may lack a page', () => {
    expect(parseArgs(['--endpoint', 'http://127.0.0.1:9222', '--open-pages'])).toMatchObject({
      endpoint: 'http://127.0.0.1:9222',
      cloud: false,
      openPages: true,
    });
  });

  it('reads --skip-css, which leaves the stylesheet checks out of the run', () => {
    expect(parseArgs(['--skip-css']).skipCss).toBe(true);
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
    expect(failed.lines.join('\n')).toContain('Sign in again at https://calendar.google.com/');
    expect(failed.lines.join('\n')).not.toContain('(stdout)');
  });

  it('names the debug flag for a local browser when CDP is not answering', () => {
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

  it('names the token and the units when the cloud browser does not answer', () => {
    const lines = outcomeSummary(
      {
        exitCode: 2,
        results: [{ name: 'calendar-sync', exitCode: 2, reason: 'cdp-unreachable', checks: [] }],
      },
      { cloud: true },
    ).lines.join('\n');

    expect(lines).toContain('the Browserless browser did not answer');
    expect(lines).toContain('BROWSERLESS_TOKEN');
    expect(lines).not.toContain('--remote-debugging-port');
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

  it('names the page that loaded but never finished populating', () => {
    const lines = outcomeSummary({
      exitCode: 2,
      results: [
        { name: 'calendar-sync', exitCode: 2, reason: 'page-not-ready', checks: [] },
        { name: 'magimail-css', exitCode: 2, reason: 'page-not-ready', checks: [] },
      ],
    }).lines.join('\n');

    expect(lines).toContain('the calendar.google.com page loaded but never finished populating');
    expect(lines).toContain('Reload https://calendar.google.com/ in the browser');
    expect(lines).toContain('the mail.google.com page loaded but never finished populating');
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
    expect(lines).toContain('apps/magical/src/main/calendar-decoder.ts');
    expect(lines).toContain('gmail-atom failed: 1 structural check(s) failed');
    expect(lines).toContain('apps/magimail/src/main/owners/mailbox/atom-poller.ts');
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
    expect(lines).toContain('gmail-atom did not run: the test account session is signed out');
  });

  it('names the socket when the page socket is the thing that failed', () => {
    const lines = outcomeSummary({
      exitCode: 2,
      results: [{ name: 'calendar-sync', exitCode: 2, reason: 'cdp-socket', checks: [] }],
    }).lines;

    expect(lines.join('\n')).toContain('never opened or stopped answering');
    expect(lines.join('\n')).toContain('still answering CDP');
  });

  it('names the Browserless session when a cloud socket is the thing that failed', () => {
    const lines = outcomeSummary(
      {
        exitCode: 2,
        results: [{ name: 'calendar-sync', exitCode: 2, reason: 'cdp-socket', checks: [] }],
      },
      { cloud: true },
    ).lines.join('\n');

    expect(lines).toContain('the Browserless dashboard');
  });

  it('names the 1Password sign-in when a cloud session is signed out', () => {
    const lines = outcomeSummary(
      {
        exitCode: 2,
        results: [{ name: 'gmail-atom', exitCode: 2, reason: 'auth-expired', checks: [] }],
      },
      { cloud: true },
    ).lines.join('\n');

    expect(lines).toContain('Google sent the Browserless session to sign in');
    expect(lines).toContain('1Password service account is connected in Browserless');
  });

  it('tells a cloud run with no baselines to pass --skip-css', () => {
    const lines = outcomeSummary(
      {
        exitCode: 2,
        results: [{ name: 'magimail-css', exitCode: 2, reason: 'baseline-missing', checks: [] }],
      },
      { cloud: true },
    ).lines.join('\n');

    expect(lines).toContain('no CSS visual baseline is recorded');
    expect(lines).toContain('--skip-css');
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
    expect(printed).not.toContain('test.account@example.com');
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
    expect(output.lines.join('\n')).toContain('Sign in again at https://calendar.google.com/');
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
    expect(printed).toContain('apps/magimail/src/main/css.ts');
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

    // One bringToFront per CSS check, one more to put the originally visible page back, and the
    // calendar discovery foregrounds its page once before it reads the calendar list.
    expect(stub.bringToFront()).toBe(4);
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
    expect(output.lines.join('\n')).not.toContain('test.account@example.com');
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

describe('opening the pages a browser lacks', () => {
  it('opens both pages in a local browser that has neither, then runs the checks', async () => {
    stub = await openStubCdp({ targets: [] });
    const output = collector();

    const result = await runLiveChecks({
      endpoint: stub.endpoint,
      cssBaselineDir: tempBaselineDir(),
      openPages: () =>
        openLocalPages({
          endpoint: stub.endpoint,
          pages: SIGNED_IN_PAGES,
          log: output.log,
          logError: output.logError,
        }),
      ...appModules(),
      log: output.log,
      logError: output.logError,
    });

    expect(stub.created).toEqual(SIGNED_IN_PAGES);
    expect(result.exitCode).toBe(0);
    expect(result.reason).toBe('passed');
    const printed = output.lines.join('\n');
    expect(printed).toContain('Opened calendar.google.com in the browser and waited');
    expect(printed).toContain('Live canary checks passed');
  });

  it('signs the session in before it opens pages or runs a check', async () => {
    stub = await openStubCdp();
    const output = collector();
    const order = [];

    const result = await runLiveChecks({
      endpoint: stub.endpoint,
      cssBaselineDir: tempBaselineDir(),
      signIn: async () => {
        order.push('sign-in');
        // Sign-in comes first, so the browser has answered nothing yet.
        expect(stub.evaluations).toEqual([]);
      },
      openPages: async () => {
        order.push('open-pages');
      },
      ...appModules(),
      log: output.log,
      logError: output.logError,
    });

    expect(order).toEqual(['sign-in', 'open-pages']);
    expect(result.exitCode).toBe(0);
  });

  it('leaves a page a local browser already has open alone', async () => {
    stub = await openStubCdp();
    const output = collector();

    const result = await runLiveChecks({
      endpoint: stub.endpoint,
      cssBaselineDir: tempBaselineDir(),
      openPages: () =>
        openLocalPages({
          endpoint: stub.endpoint,
          pages: SIGNED_IN_PAGES,
          log: output.log,
          logError: output.logError,
        }),
      ...appModules(),
      log: output.log,
      logError: output.logError,
    });

    expect(stub.created).toEqual([]);
    expect(result.exitCode).toBe(0);
    expect(output.lines.join('\n')).toContain('calendar.google.com is already open in the browser');
  });
});

describe('skipping the stylesheet checks', () => {
  it('leaves both stylesheet checks out of the run and the summary', async () => {
    stub = await openStubCdp();
    const output = collector();

    const result = await runLiveChecks({
      endpoint: stub.endpoint,
      skipCss: true,
      ...appModules({ magimailCss: undefined, magicalCss: undefined }),
      log: output.log,
      logError: output.logError,
    });

    expect(result.exitCode).toBe(0);
    expect(result.results.map((check) => check.name)).toEqual([
      'calendar-sync',
      'calendar-poller',
      'calendar-recurrence',
      'calendar-invites',
      'calendar-tasks',
      'gmail-atom',
      'gmail-categories',
    ]);
    expect(output.lines.join('\n')).not.toContain('magimail-css');
    // Calendar discovery foregrounds its page once; the CSS checks are skipped, so nothing else
    // brings a page to the front.
    expect(stub.bringToFront()).toBe(1);
  });

  it('runs the stylesheet checks when they are not skipped, so the flag decides', async () => {
    stub = await openStubCdp();
    const output = collector();

    const result = await runLiveChecks({
      endpoint: stub.endpoint,
      cssBaselineDir: tempBaselineDir(),
      ...appModules(),
      log: output.log,
      logError: output.logError,
    });

    expect(result.results.map((check) => check.name)).toContain('magimail-css');
    expect(result.results.map((check) => check.name)).toContain('magical-css');
  });
});

describe('running against a Browserless cloud browser', () => {
  /** A connector pointed at the stub cloud browser, on the stealth route it signs in on. */
  const connectorFor = (cloud, options = {}) =>
    createCloudConnector({ url: cloud.url('stub-token', 'op_int_stub'), ...options });

  it('opens the calendar and mail pages, then passes every check through one connection', async () => {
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
      cssBaselineDir: tempBaselineDir(),
      cloud: true,
      ...appModules(),
      log: output.log,
      logError: output.logError,
    });
    await cloud.close();

    expect(opened.map((entry) => entry.pageHost)).toEqual([
      'calendar.google.com',
      'mail.google.com',
    ]);
    expect(opened.every((entry) => entry.created && entry.loaded)).toBe(true);
    expect(cloudStub.clouds[0].created).toEqual(SIGNED_IN_PAGES);
    expect(result.exitCode).toBe(0);
    expect(result.reason).toBe('passed');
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
    // One session for the whole run: a second connection would be a second browser.
    expect(cloudStub.clouds).toHaveLength(1);
    const printed = output.lines.join('\n');
    expect(printed).toContain('Live canary checks passed');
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
      cssBaselineDir: tempBaselineDir(),
      cloud: true,
      ...appModules(),
      log: output.log,
      logError: output.logError,
    });
    await cloud.close();

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('auth-expired');
    const printed = output.lines.join('\n');
    expect(printed).toContain('Google sent the Browserless session to sign in');
    expect(printed).toContain('1Password service account is connected in Browserless');
    // A local browser's own procedure is not the one to take, so it is not offered.
    expect(printed).not.toContain('in that browser');
  });

  it('reports a socket that never opened as not judged, naming the token and the units', async () => {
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
      cssBaselineDir: tempBaselineDir(),
      cloud: true,
      ...appModules(),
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
      cssBaselineDir: tempBaselineDir(),
      cloud: true,
      ...appModules(),
      log: output.log,
      logError: output.logError,
    });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('cloud-session-closed');
    const printed = output.lines.join('\n');
    expect(printed).toContain('the Browserless session ended before the check finished');
    expect(printed).toContain('The vendor ends long sessions');
    expect(printed).not.toContain('free-plan');
    expect(printed).not.toContain('in that browser');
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
      cssBaselineDir: tempBaselineDir(),
      cloud: true,
      ...appModules(),
      log: output.log,
      logError: output.logError,
    });
    await cloud.close();

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('auth-expired');
    expect(result.results.every((check) => check.reason === 'auth-expired')).toBe(true);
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
      cssBaselineDir: tempBaselineDir(),
      cloud: true,
      ...appModules(),
      log: output.log,
      logError: output.logError,
    });
    await cloud.close();

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('no-calendar-target');
    expect(output.lines.join('\n')).toContain('--open-pages');
  });
});
