import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { recordMagimailCssBaselines, runMagimailCssCheck } from './magimail-css.mjs';

const RESTORE =
  'saturate(0.909091) contrast(1.176471) brightness(0.833333) hue-rotate(180deg) invert(1)';
const DARK_PAGE_FILTER =
  'invert(1) hue-rotate(180deg) brightness(1.2) contrast(0.85) saturate(1.1)';

/** A stand-in for the production module, so the check runs without a build. */
const css = {
  RESTORE_FILTER: RESTORE,
  composeGmailCss: (options = {}) => `/* mail ${JSON.stringify(options)} */`,
  getSubframeDarkModeCss: () => `/* subframe dark ${RESTORE} */`,
  getSubframeLightModeCss: () => '/* subframe light */',
};

const one = (styles) => ({ count: 1, styles: [styles] });

/** The inbox every pass expects before a row can mean anything. */
const page = {
  banner: one({ 'background-color': 'rgba(0, 0, 0, 0)', display: 'block' }),
  navigation: one({ 'background-color': 'rgba(0, 0, 0, 0)', display: 'flex' }),
  main: one({ display: 'block' }),
  rows: { count: 2, styles: [{ display: 'flex' }, { display: 'flex' }] },
};

/**
 * A CDP session that answers the check's expressions from a fixture.
 *
 * `measures` may be an object keyed by probe key or a function of the probe and the last applied
 * sheet, which is how a test varies one pass's value while the rest of the page stays default.
 */
function fakeSession({
  measures = () => undefined,
  ads = {
    count: 2,
    rows: [
      { ad: false, display: 'flex' },
      { ad: true, display: 'none' },
    ],
  },
  frames = [],
  screenshot = Buffer.from('crop'),
  subframeCount = 0,
  firstError = null,
  probes,
} = {}) {
  const calls = [];
  let lastSheet = '';
  const look = typeof measures === 'function' ? measures : (probe) => measures[probe.key];

  return {
    calls,
    async send(method, params = {}) {
      calls.push({ method, params });
      if (method === 'Runtime.evaluate') {
        if (firstError) return { transportError: firstError };
        const expression = params.expression;
        if (expression.includes('canary-css-apply')) {
          lastSheet = expression;
          return { result: { result: { value: 5 } } };
        }
        if (expression.includes('canary-css-clear')) {
          return { result: { result: { value: true } } };
        }
        if (expression.includes('canary-css-measure')) {
          const match = /const probes = (\[[\s\S]*?\]);\n {2}const out = \{\};/.exec(expression);
          const list = match ? JSON.parse(match[1]) : [];
          if (probes) probes.push(...list);
          const out = {};
          for (const probe of list) {
            out[probe.key] = look(probe, lastSheet) ?? page[probe.key] ?? { count: 0, styles: [] };
          }
          return { result: { result: { value: out } } };
        }
        if (expression.includes('canary-css-ads')) {
          return { result: { result: { value: ads } } };
        }
        if (expression.includes('canary-css-subframe-count')) {
          return { result: { result: { value: subframeCount } } };
        }
      }
      if (method === 'Page.getFrameTree') {
        return {
          result: {
            frameTree: {
              frame: { id: 'main', url: 'https://mail.google.com/' },
              childFrames: frames,
            },
          },
        };
      }
      if (method === 'Page.createIsolatedWorld') return { result: { executionContextId: 9 } };
      if (method === 'Page.captureScreenshot') {
        return { result: { data: screenshot.toString('base64') } };
      }
      return { result: {} };
    },
  };
}

const tempDir = ({ seed = false } = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'canary-magimail-css-test-'));
  if (seed) {
    for (const name of ['magimail-lockup-light', 'magimail-lockup-dark', 'magimail-rail-dark']) {
      fs.writeFileSync(path.join(dir, `${name}.png`), Buffer.from('crop'));
    }
  }
  return dir;
};

const rowOf = (result, name) => result.checks.find((check) => check.name === name);

describe('the Magimail stylesheet check', () => {
  it('judges the page state first and reports a page that is not an inbox as not judged', async () => {
    const session = fakeSession({
      measures: { banner: one({ display: 'none' }) },
    });

    const result = await runMagimailCssCheck({
      session,
      css,
      baselineDir: tempDir(),
    });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('page-not-ready');
    expect(rowOf(result, 'Page state').status).toBe('skip');
    expect(rowOf(result, 'Page state').detail).toContain('header[role="banner"]');
  });

  it('propagates a transport error rather than passing', async () => {
    const session = fakeSession({ firstError: 'no-mail-target' });

    const result = await runMagimailCssCheck({ session, css, baselineDir: tempDir() });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('no-mail-target');
    expect(result.checks).toEqual([]);
  });

  it('fails the dark inversion row when html is not inverted or the body is filtered too', async () => {
    const session = fakeSession({
      measures: (probe) => {
        if (probe.key === 'html' && probe.properties[0] === 'filter') {
          return one({ filter: 'none', 'color-scheme': 'dark' });
        }
        if (probe.key === 'body' && probe.properties[0] === 'filter') {
          return one({ filter: DARK_PAGE_FILTER });
        }
        return undefined;
      },
    });

    const result = await runMagimailCssCheck({ session, css, baselineDir: tempDir() });

    const inversion = rowOf(result, 'Dark inversion');
    expect(inversion.status).toBe('fail');
    expect(inversion.detail).toContain('html filter is "none"');
    expect(inversion.detail).toContain('body filter is');
  });

  it('fails the ad row check when the ad hiding takes a genuine inbox row', async () => {
    const session = fakeSession({
      ads: {
        count: 2,
        rows: [
          { ad: false, display: 'none' },
          { ad: false, display: 'flex' },
        ],
      },
    });

    const result = await runMagimailCssCheck({ session, css, baselineDir: tempDir() });

    const visible = rowOf(result, 'Ad rows visible');
    expect(visible.status).toBe('fail');
    expect(visible.detail).toContain('hid 1 of 2 inbox row(s) that carry no ad marker');
    expect(rowOf(result, 'Ad row hidden').status).toBe('skip');
  });

  it('passes both ad rows when the only hidden row is an ad', async () => {
    const session = fakeSession();

    const result = await runMagimailCssCheck({ session, css, baselineDir: tempDir() });

    expect(rowOf(result, 'Ad rows visible').status).toBe('pass');
    expect(rowOf(result, 'Ad row hidden').status).toBe('pass');
    expect(rowOf(result, 'Ad row hidden').detail).toContain('hid 1 ad row(s)');
  });

  it('fails the launcher row when #gbwa is missing or visible', async () => {
    const missing = await runMagimailCssCheck({
      session: fakeSession({ measures: { launcher: { count: 0, styles: [] } } }),
      css,
      baselineDir: tempDir(),
    });
    expect(rowOf(missing, 'Apps launcher').status).toBe('fail');
    expect(rowOf(missing, 'Apps launcher').detail).toContain('matched nothing');

    const showing = await runMagimailCssCheck({
      session: fakeSession({ measures: { launcher: one({ display: 'inline-block' }) } }),
      css,
      baselineDir: tempDir(),
    });
    expect(rowOf(showing, 'Apps launcher').status).toBe('fail');
    expect(rowOf(showing, 'Apps launcher').detail).toContain('the launcher is showing');
  });

  it('fails the lockup row when the Gmail lockup is gone from the header', async () => {
    const session = fakeSession({
      measures: (probe) => (probe.key === 'lockupImg' ? { count: 0, styles: [] } : undefined),
    });

    const result = await runMagimailCssCheck({ session, css, baselineDir: tempDir() });

    const lockup = rowOf(result, 'Gmail lockup');
    expect(lockup.status).toBe('fail');
    expect(lockup.detail).toContain('matched nothing');
  });

  it('fails the companion sidebar row when the strip stays visible', async () => {
    const session = fakeSession({
      measures: (probe) =>
        probe.key === 'companion' && probe.properties[0] === 'display'
          ? one({ display: 'flex' })
          : undefined,
    });

    const result = await runMagimailCssCheck({ session, css, baselineDir: tempDir() });

    const hidden = rowOf(result, 'Companion sidebar hidden');
    expect(hidden.status).toBe('fail');
    expect(hidden.detail).toContain('the companion strip is visible');
  });

  it('skips the category fold and the subframe rows when the page carries no state for them', async () => {
    const result = await runMagimailCssCheck({
      session: fakeSession(),
      css,
      baselineDir: tempDir(),
    });

    expect(rowOf(result, 'Category fold').status).toBe('skip');
    expect(rowOf(result, 'Subframe inversion').status).toBe('skip');
    expect(rowOf(result, 'Subframe light resets').status).toBe('skip');
    expect(rowOf(result, 'Subframe inversion').detail).toContain('no companion subframe');
  });

  it('measures the subframe sheet inside a live http child frame', async () => {
    const probes = [];
    const session = fakeSession({
      frames: [{ frame: { id: 'widget', url: 'https://ogs.google.com/u/0/widget/app' } }],
      subframeCount: 4,
      probes,
      measures: (probe, lastSheet) => {
        if (probe.key === 'backgrounds') {
          return {
            count: 1,
            styles: [{ filter: lastSheet.includes('hue-rotate(180deg)') ? RESTORE : 'none' }],
          };
        }
        if (probe.key === 'monochromeSvgs') return one({ filter: 'none' });
        return undefined;
      },
    });

    const result = await runMagimailCssCheck({ session, css, baselineDir: tempDir() });

    expect(rowOf(result, 'Subframe inversion').status).toBe('pass');
    expect(rowOf(result, 'Subframe light resets').status).toBe('pass');
    // Both passes read the child frame through its own execution context.
    const worlds = session.calls.filter((call) => call.method === 'Page.createIsolatedWorld');
    expect(worlds.length).toBeGreaterThanOrEqual(2);
    const framed = session.calls.filter(
      (call) => call.method === 'Runtime.evaluate' && call.params.contextId === 9,
    );
    expect(framed.length).toBeGreaterThanOrEqual(4);
  });

  it('does not write a baseline while checking, and reports a missing one as not judged', async () => {
    const written = [];
    const result = await runMagimailCssCheck({
      session: fakeSession({
        measures: {
          lockupAnchor: one({ rect: { x: 0, y: 0, width: 100, height: 40 } }),
          rail: one({ rect: { x: 0, y: 64, width: 56, height: 600 } }),
        },
      }),
      css,
      baselineDir: tempDir(),
      writeCurrent: (file, buffer) => written.push({ file, buffer }),
    });

    expect(written).toEqual([]);
    const crops = result.checks.filter((check) => check.name === 'Baseline crops');
    expect(crops.length).toBe(3);
    expect(crops.every((check) => check.status === 'skip')).toBe(true);
    expect(crops[0].detail).toContain('--record-css-baseline');
  });

  it('leaves the page as found whatever the check finds', async () => {
    const session = fakeSession();

    await runMagimailCssCheck({ session, css, baselineDir: tempDir() });

    const methods = session.calls.map((call) => call.method);
    expect(methods).toContain('Emulation.clearDeviceMetricsOverride');
    expect(methods).toContain('Emulation.setEmulatedMedia');
    expect(session.calls.at(-1).params.features).toEqual([]);
    expect(
      session.calls.some(
        (call) =>
          call.method === 'Runtime.evaluate' && call.params.expression.includes('canary-css-clear'),
      ),
    ).toBe(true);
  });
});

describe('recording the Magimail baselines', () => {
  const withCrops = () =>
    fakeSession({
      measures: {
        lockupAnchor: one({ rect: { x: 0, y: 0, width: 100, height: 40 } }),
        rail: one({ rect: { x: 0, y: 64, width: 56, height: 600 } }),
      },
    });

  it('writes the three crops and never prints the image bytes', async () => {
    const dir = tempDir();

    const result = await recordMagimailCssBaselines({
      session: withCrops(),
      css,
      baselineDir: dir,
    });

    expect(result.exitCode).toBe(0);
    expect(result.written.map((entry) => entry.name)).toEqual([
      'magimail-lockup-light',
      'magimail-lockup-dark',
      'magimail-rail-dark',
    ]);
    expect(fs.readFileSync(path.join(dir, 'magimail-lockup-dark.png'), 'utf8')).toBe('crop');
  });

  it('refuses to replace an existing baseline until it is adopted', async () => {
    const dir = tempDir({ seed: true });
    fs.writeFileSync(path.join(dir, 'magimail-lockup-dark.png'), 'older');

    const refused = await recordMagimailCssBaselines({
      session: withCrops(),
      css,
      baselineDir: dir,
    });
    expect(refused.exitCode).toBe(1);
    expect(fs.readFileSync(path.join(dir, 'magimail-lockup-dark.png'), 'utf8')).toBe('older');

    const adopted = await recordMagimailCssBaselines({
      session: withCrops(),
      css,
      baselineDir: dir,
      adopt: true,
    });
    expect(adopted.exitCode).toBe(0);
    expect(fs.readFileSync(path.join(dir, 'magimail-lockup-dark.png'), 'utf8')).toBe('crop');
  });
});
