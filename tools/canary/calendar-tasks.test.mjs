import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
  TASKS_DISCOVERY_EXPRESSION,
  inspectRequestHeaders,
  runTasksCanary,
} from './calendar-tasks.mjs';

/**
 * `TasksPoller` is Magical's build, which a test run does not have. What these tests exercise is
 * the canary's own side of the contract: a poller of the same shape, which signs with the cookie
 * and the headers it is handed and one request through the fetch it was handed.
 */
const TASKS_URL =
  'https://tasks-pa.clients6.google.com/$rpc/google.internal.tasks.v1.TasksApiService/Sync';

const SAPISID = 'sapisid-cookie-value-that-must-not-be-printed';
const API_KEY = `AIza${'k'.repeat(35)}`;

const namedError = (name, message = 'stub failure') => Object.assign(new Error(message), { name });

/** The headers Magical's `tasksSyncHeaders` builds, as a poller would hand them to its fetch. */
function headersOf(options, { omit = [], apiKey = true } = {}) {
  const headers = {
    'Content-Type': 'application/json+protobuf',
    Authorization: 'SAPISIDHASH 1767225600_0000000000000000000000000000000000000000_u',
    'X-User-Agent': 'grpc-web-javascript/0.1',
    'X-Goog-AuthUser': String(options.accountIndex ?? 0),
    Origin: 'https://calendar.google.com',
  };
  if (apiKey && options.apiKey) headers['X-Goog-Api-Key'] = options.apiKey;
  for (const name of omit) delete headers[name];
  return headers;
}

function tasksModule({
  result = { tasks: new Map(), tasksById: new Map(), occurrences: [] },
  failure = null,
  headers = {},
} = {}) {
  return {
    TasksPoller: class {
      constructor(options) {
        this.options = options;
        tasksModule.last = this;
      }

      async fetchTasks() {
        const sapisid = await this.options.getSapisidImpl();
        tasksModule.seenSapisid = sapisid;
        const response = await this.options.fetchImpl(TASKS_URL, {
          method: 'POST',
          headers: headersOf(this.options, headers),
          body: JSON.stringify([1]),
          credentials: 'include',
        });
        if (failure) throw failure;
        const text = await response.text();
        if (!response.ok) throw namedError('TasksDecodeError', `returned HTTP ${response.status}`);
        try {
          JSON.parse(text.replace(/^\)\]\}'\n+/, ''));
        } catch {
          throw namedError('TasksDecodeError', 'Invalid JSON payload');
        }
        return result;
      }
    },
  };
}

/** A session on the signed-in calendar page, answering the discovery, the jar read and the fetch. */
function sessionOf({
  identity = { gaiaId: '123456789012345678901', apiKey: API_KEY },
  cookies,
  answer,
} = {}) {
  return {
    send: async (method, params) => {
      if (params?.expression === TASKS_DISCOVERY_EXPRESSION) {
        return { result: { result: { value: identity } } };
      }
      if (method === 'Storage.getCookies') {
        return {
          result: {
            cookies:
              cookies === undefined
                ? [
                    { name: 'SID', value: 'sid-cookie-value' },
                    { name: 'SAPISID', value: SAPISID },
                  ]
                : cookies,
          },
        };
      }
      return { result: {} };
    },
    fetch: async () =>
      answer ?? {
        ok: true,
        status: 200,
        text: ")]}'\n\n[]",
        headers: { 'content-type': 'application/json; charset=UTF-8' },
      },
  };
}

function collector() {
  const lines = [];
  const push = (...args) =>
    lines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  return { lines, log: push, logError: push };
}

async function runOn({ session = sessionOf(), tasks = tasksModule() } = {}) {
  const output = collector();
  const result = await runTasksCanary({
    session,
    tasks,
    log: output.log,
    logError: output.logError,
  });
  return { ...result, output: output.lines.join('\n') };
}

const taskEntry = (overrides = {}) => ({
  taskId: 'task-1',
  title: 'Secret Task Title',
  calendarEventId: null,
  startTime: new Date('2026-01-06T09:00:00Z'),
  isAllDay: false,
  completed: false,
  completedAt: null,
  ...overrides,
});

describe('the page identity read', () => {
  const documentOf = ({ initialdata, config }) => ({
    getElementById: (id) =>
      id === 'initialdata' && initialdata ? { textContent: initialdata } : null,
    querySelector: (selector) =>
      selector === 'script[data-id="_gd"]' && config ? { textContent: config } : null,
  });

  it('reads the Gaia ID and the page’s API key out of the calendar page', () => {
    const initialdata = JSON.stringify([['something', '123456789012345678901']]);
    const value = vm.runInNewContext(TASKS_DISCOVERY_EXPRESSION, {
      document: documentOf({ initialdata, config: `_WIZ_global_data={"key":"${API_KEY}"}` }),
    });

    expect(value).toEqual({ gaiaId: '123456789012345678901', apiKey: API_KEY });
  });

  it('reports nothing rather than guessing when the page carries neither', () => {
    const value = vm.runInNewContext(TASKS_DISCOVERY_EXPRESSION, {
      document: documentOf({ initialdata: 'not json', config: '' }),
    });

    expect(value).toEqual({ gaiaId: null, apiKey: null });
  });
});

describe('reading the request the poller signed', () => {
  it('reads which headers were carried without keeping their values', () => {
    const shape = inspectRequestHeaders(headersOf({ apiKey: API_KEY }));

    expect(shape).toEqual({
      authorizationScheme: 'SAPISIDHASH',
      contentType: 'application/json+protobuf',
      originMatches: true,
      hasAuthUser: true,
      hasUserAgent: true,
      hasApiKey: true,
    });
    expect(Object.values(shape)).not.toContain(
      'SAPISIDHASH 1767225600_0000000000000000000000000000000000000000_u',
    );
  });

  it('reads a header set whose names are spelled in another case', () => {
    const shape = inspectRequestHeaders({
      authorization: 'SAPISIDHASH 1_abc_u',
      'content-type': 'application/json+protobuf',
      origin: 'https://calendar.google.com',
      'x-goog-authuser': '1',
      'x-user-agent': 'grpc-web-javascript/0.1',
    });

    expect(shape.authorizationScheme).toBe('SAPISIDHASH');
    expect(shape.originMatches).toBe(true);
    expect(shape.hasApiKey).toBe(false);
  });
});

describe('running the Tasks check', () => {
  it('passes a signed read, printing neither the cookie, the key nor a task title', async () => {
    const result = await runOn();

    expect(result.exitCode).toBe(0);
    expect(result.reason).toBe('passed');
    expect(result.checks.map((check) => check.name)).toEqual([
      'Signed Request',
      'Page API Key',
      'Tasks Sync',
      'Account Tasks',
      'Calendar Bindings',
      'Recurring Occurrences',
    ]);
    expect(tasksModule.seenSapisid).toBe(SAPISID);
    expect(result.output).toContain('the request carried a SAPISIDHASH signature');
    expect(result.output).not.toContain(SAPISID);
    expect(result.output).not.toContain('sid-cookie-value');
    expect(result.output).not.toContain(API_KEY);
  });

  it('skips the task rows explicitly when the account holds none', async () => {
    const result = await runOn();

    expect(result.checks.find((check) => check.name === 'Account Tasks').status).toBe('skip');
    expect(result.checks.find((check) => check.name === 'Account Tasks').detail).toContain(
      'holds no tasks',
    );
    expect(result.checks.find((check) => check.name === 'Calendar Bindings').status).toBe('skip');
    expect(result.checks.find((check) => check.name === 'Recurring Occurrences').status).toBe(
      'skip',
    );
  });

  it('passes the task rows when the account holds tasks, a binding and an occurrence', async () => {
    const result = await runOn({
      tasks: tasksModule({
        result: {
          tasks: new Map([['evt-1', taskEntry({ calendarEventId: 'evt-1' })]]),
          tasksById: new Map([
            ['task-1', taskEntry({ calendarEventId: 'evt-1' })],
            ['task-2', taskEntry({ taskId: 'task-2' })],
          ]),
          occurrences: [{ taskId: 'task-2', title: 'Secret Task Title' }],
        },
      }),
    });

    expect(result.exitCode).toBe(0);
    expect(result.checks.find((check) => check.name === 'Account Tasks').detail).toContain(
      'read 2 task(s)',
    );
    expect(result.checks.find((check) => check.name === 'Calendar Bindings').detail).toContain(
      '1 of 2 task(s) are drawn on the calendar',
    );
    expect(result.checks.find((check) => check.name === 'Recurring Occurrences').status).toBe(
      'pass',
    );
    expect(result.output).not.toContain('Secret Task Title');
  });

  it('fails rather than reporting an empty account when the page carries no Gaia ID', async () => {
    const result = await runOn({
      session: sessionOf({ identity: { gaiaId: null, apiKey: null } }),
    });

    expect(result.exitCode).toBe(1);
    expect(result.reason).toBe('failed');
    expect(result.checks).toEqual([
      {
        name: 'Page Identity',
        status: 'fail',
        detail: expect.stringContaining('no Gaia ID'),
      },
    ]);
  });

  it('reports a jar with no SAPISID cookie as an expired session', async () => {
    const result = await runOn({
      session: sessionOf({ cookies: [{ name: 'SID', value: 'sid-cookie-value' }] }),
    });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('auth-expired');
    expect(result.checks).toEqual([]);
    expect(result.output).toContain('[AUTH EXPIRED]');
    expect(result.output).not.toContain('sid-cookie-value');
  });

  it.each([
    ['TasksSessionExpiredError', 'auth-expired'],
    ['TasksRefusedError', 'restricted'],
    ['TasksRateLimitedError', 'rate-limited'],
    ['TasksNetworkError', 'transport-error'],
  ])('reports %s as %s without inventing a verdict', async (name, reason) => {
    const result = await runOn({ tasks: tasksModule({ failure: namedError(name) }) });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe(reason);
    expect(result.checks).toEqual([]);
  });

  it('fails an answer Google gave that the decoder could not read', async () => {
    const result = await runOn({
      session: sessionOf({ answer: { ok: true, status: 200, text: 'not json', headers: {} } }),
    });

    expect(result.exitCode).toBe(1);
    expect(result.reason).toBe('failed');
    expect(result.checks.find((check) => check.name === 'Tasks Sync').status).toBe('fail');
  });

  it('fails a request that did not carry the headers the RPC needs', async () => {
    const result = await runOn({
      tasks: tasksModule({ headers: { omit: ['Authorization', 'Origin'] } }),
    });

    expect(result.exitCode).toBe(1);
    const signed = result.checks.find((check) => check.name === 'Signed Request');
    expect(signed.status).toBe('fail');
    expect(signed.detail).toContain('no SAPISIDHASH authorization header');
    expect(signed.detail).toContain('no calendar.google.com Origin header');
  });

  it('skips the API key check when the page carries no key', async () => {
    const result = await runOn({
      session: sessionOf({ identity: { gaiaId: '123456789012345678901', apiKey: null } }),
    });

    expect(result.exitCode).toBe(0);
    const key = result.checks.find((check) => check.name === 'Page API Key');
    expect(key.status).toBe('skip');
    expect(key.detail).toContain('carries no API key');
  });

  it('fails when the page carries a key the request did not send', async () => {
    const result = await runOn({ tasks: tasksModule({ headers: { apiKey: false } }) });

    expect(result.exitCode).toBe(1);
    const key = result.checks.find((check) => check.name === 'Page API Key');
    expect(key.status).toBe('fail');
    expect(key.detail).toContain('did not send');
  });

  it('reports a page fetch that never reached Google as a transport failure', async () => {
    const result = await runOn({
      session: sessionOf({ answer: { ok: false, status: 0, error: 'TypeError: Failed to fetch' } }),
    });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('transport-error');
  });

  it('reports a page that answered the discovery with nothing as a failure to read the page', async () => {
    const result = await runOn({ session: sessionOf({ identity: {} }) });

    expect(result.exitCode).toBe(1);
    expect(result.reason).toBe('failed');
  });
});
