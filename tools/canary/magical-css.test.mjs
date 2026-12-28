import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { recordMagicalCssBaselines, runMagicalCssCheck } from './magical-css.mjs';

const SIDE_PANEL_FILTER =
  'invert(1) hue-rotate(180deg) brightness(1.2) contrast(0.85) saturate(1.1)';

/** A stand-in for the production module, so the check runs without a build. */
const css = {
  getCalendarCss: (options = {}) => `/* calendar ${JSON.stringify(options)} */`,
};

const one = (styles) => ({ count: 1, styles: [styles] });

/** The week view every pass expects before a row can mean anything. */
const page = {
  banner: one({ display: 'block' }),
  main: one({ display: 'block' }),
  grids: { count: 2, styles: [{ display: 'table' }, { display: 'flex' }] },
};

/** A CDP session that answers the check's expressions from a fixture. */
function fakeSession({
  measures = {},
  frames = [],
  screenshot = Buffer.from('crop'),
  firstError = null,
} = {}) {
  const calls = [];
  const look = (probe) => (typeof measures === 'function' ? measures(probe) : measures[probe.key]);

  return {
    calls,
    async send(method, params = {}) {
      calls.push({ method, params });
      if (method === 'Runtime.evaluate') {
        if (firstError) return { transportError: firstError };
        const expression = params.expression;
        if (expression.includes('canary-css-apply')) {
          return { result: { result: { value: 5 } } };
        }
        if (expression.includes('canary-css-clear')) {
          return { result: { result: { value: true } } };
        }
        if (expression.includes('canary-css-measure')) {
          const match = /const probes = (\[[\s\S]*?\]);\n {2}const out = \{\};/.exec(expression);
          const list = match ? JSON.parse(match[1]) : [];
          const out = {};
          for (const probe of list) {
            out[probe.key] = look(probe) ?? page[probe.key] ?? { count: 0, styles: [] };
          }
          return { result: { result: { value: out } } };
        }
      }
      if (method === 'Page.getFrameTree') {
        return {
          result: {
            frameTree: {
              frame: { id: 'main', url: 'https://calendar.google.com/' },
              childFrames: frames,
            },
          },
        };
      }
      if (method === 'Page.captureScreenshot') {
        return { result: { data: screenshot.toString('base64') } };
      }
      return { result: {} };
    },
  };
}

const tempDir = ({ seed = false } = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'canary-magical-css-test-'));
  if (seed) fs.writeFileSync(path.join(dir, 'magical-today-controls.png'), Buffer.from('crop'));
  return dir;
};

const rowOf = (result, name) => result.checks.find((check) => check.name === name);

describe('the Magical stylesheet check', () => {
  it('reports a page with no visible grid as not judged', async () => {
    const session = fakeSession({
      measures: { grids: { count: 1, styles: [{ display: 'none' }] } },
    });

    const result = await runMagicalCssCheck({ session, css, baselineDir: tempDir() });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('page-not-ready');
    expect(rowOf(result, 'Page state').detail).toContain('a calendar grid is hidden');
  });

  it('propagates a transport error rather than passing', async () => {
    const session = fakeSession({ firstError: 'no-calendar-target' });

    const result = await runMagicalCssCheck({ session, css, baselineDir: tempDir() });

    expect(result.exitCode).toBe(2);
    expect(result.reason).toBe('no-calendar-target');
    expect(result.checks).toEqual([]);
  });

  it('fails the banner layout row when a rule stops holding', async () => {
    const session = fakeSession({
      measures: {
        middle: one({ 'min-width': '0px', flex: '0 1 auto', display: 'block' }),
        todayGroup: one({ 'flex-shrink': '1', rect: { x: 0, y: 0, width: 174, height: 48 } }),
      },
    });

    const result = await runMagicalCssCheck({ session, css, baselineDir: tempDir() });

    const layout = rowOf(result, 'Banner layout');
    expect(layout.status).toBe('fail');
    expect(layout.detail).toContain('middle flex is "0 1 auto"');
  });

  it('fails the date heading row when it collapses at the narrow viewport', async () => {
    const session = fakeSession({
      measures: (probe) => {
        if (probe.key === 'dateHeading') {
          return one({
            'min-width': '0px',
            flex: '0 1 auto',
            overflow: 'hidden',
            rect: { x: 0, y: 10, width: 0, height: 44 },
          });
        }
        return undefined;
      },
    });

    const result = await runMagicalCssCheck({ session, css, baselineDir: tempDir() });

    const date = rowOf(result, 'Date heading');
    expect(date.status).toBe('fail');
    expect(date.detail).toContain('has no width at the narrow viewport');
  });

  it('fails the companion rail row when an element carrying the rail hook stays visible', async () => {
    const session = fakeSession({
      measures: {
        sidePanel: {
          count: 3,
          styles: [{ display: 'none' }, { display: 'flex' }, { display: 'none' }],
        },
      },
    });

    const result = await runMagicalCssCheck({ session, css, baselineDir: tempDir() });

    const hidden = rowOf(result, 'Companion rail hidden');
    expect(hidden.status).toBe('fail');
    expect(hidden.detail).toContain('1 companion rail element(s) are still visible');
  });

  it('fails the tasks switcher row when the switcher is still showing or the rail goes with it', async () => {
    const showing = await runMagicalCssCheck({
      session: fakeSession({ measures: { tasksSwitcher: one({ display: 'flex' }) } }),
      css,
      baselineDir: tempDir(),
    });
    expect(rowOf(showing, 'Tasks switcher hidden').status).toBe('fail');
    expect(rowOf(showing, 'Tasks switcher hidden').detail).toContain('still visible');

    const tookRail = await runMagicalCssCheck({
      session: fakeSession({
        measures: {
          tasksSwitcher: one({ display: 'none' }),
          tablist: one({ display: 'none' }),
        },
      }),
      css,
      baselineDir: tempDir(),
    });
    expect(rowOf(tookRail, 'Tasks switcher hidden').status).toBe('fail');
    expect(rowOf(tookRail, 'Tasks switcher hidden').detail).toContain('rail tablist is hidden');
  });

  it('fails the opaque panels row when a panel falls back off the Canvas colour', async () => {
    const result = await runMagicalCssCheck({
      session: fakeSession({
        measures: {
          canvas: one({ 'background-color': 'rgb(255, 255, 255)' }),
          listboxes: one({ 'background-color': 'rgba(0, 0, 0, 0)' }),
        },
      }),
      css,
      baselineDir: tempDir(),
    });

    const panels = rowOf(result, 'Opaque panels');
    expect(panels.status).toBe('fail');
    expect(panels.detail).toContain('listbox(es) is rgba(0, 0, 0, 0)');
  });

  it('skips the opaque panels row when the page carries no panel to judge', async () => {
    const result = await runMagicalCssCheck({
      session: fakeSession({
        measures: { canvas: one({ 'background-color': 'rgb(255, 255, 255)' }) },
      }),
      css,
      baselineDir: tempDir(),
    });

    expect(rowOf(result, 'Opaque panels').status).toBe('skip');
  });

  it('skips the side-panel inversion row until a companion panel with a frame is open', async () => {
    const result = await runMagicalCssCheck({
      session: fakeSession({
        measures: {
          sidePanel: { count: 0, styles: [] },
          selectedTasksTab: { count: 0, styles: [] },
        },
      }),
      css,
      baselineDir: tempDir(),
    });

    expect(rowOf(result, 'Side-panel inversion').status).toBe('skip');
    expect(rowOf(result, 'Side-panel inversion').detail).toContain('needs a click');
  });

  it('judges the side-panel inversion when a panel is open, unless Tasks is the selected route', async () => {
    const wrong = await runMagicalCssCheck({
      session: fakeSession({
        measures: {
          sidePanel: one({ filter: 'none' }),
          selectedTasksTab: { count: 0, styles: [] },
        },
      }),
      css,
      baselineDir: tempDir(),
    });
    expect(rowOf(wrong, 'Side-panel inversion').status).toBe('fail');

    const right = await runMagicalCssCheck({
      session: fakeSession({
        measures: {
          sidePanel: one({ filter: SIDE_PANEL_FILTER }),
          selectedTasksTab: { count: 0, styles: [] },
        },
      }),
      css,
      baselineDir: tempDir(),
    });
    expect(rowOf(right, 'Side-panel inversion').status).toBe('pass');

    const tasksRoute = await runMagicalCssCheck({
      session: fakeSession({
        measures: {
          sidePanel: one({ filter: 'none' }),
          selectedTasksTab: one({ display: 'flex' }),
        },
      }),
      css,
      baselineDir: tempDir(),
    });
    expect(rowOf(tasksRoute, 'Side-panel inversion').status).toBe('skip');
  });

  it('excludes the transparency rules explicitly rather than passing them', async () => {
    const result = await runMagicalCssCheck({
      session: fakeSession(),
      css,
      baselineDir: tempDir(),
    });

    const excluded = rowOf(result, 'Transparency rules');
    expect(excluded.status).toBe('skip');
    expect(excluded.detail).toContain('vibrancy');
  });

  it('skips the event editor header until an editor is open, and judges it when one is', async () => {
    const closed = await runMagicalCssCheck({
      session: fakeSession(),
      css,
      baselineDir: tempDir(),
    });
    expect(rowOf(closed, 'Event editor header').status).toBe('skip');

    const open = await runMagicalCssCheck({
      session: fakeSession({
        measures: {
          editorTitle: one({ display: 'block' }),
          editorHeaderRows: {
            count: 2,
            styles: [
              { 'justify-content': 'flex-start', gap: '10px' },
              { 'justify-content': 'space-between', gap: 'normal' },
            ],
          },
        },
      }),
      css,
      baselineDir: tempDir(),
    });
    expect(rowOf(open, 'Event editor header').status).toBe('fail');
    expect(rowOf(open, 'Event editor header').detail).toContain('space-between');
  });

  it('reports a missing baseline as not judged and never writes one while checking', async () => {
    const written = [];
    const result = await runMagicalCssCheck({
      session: fakeSession({
        measures: {
          todayGroup: one({ 'flex-shrink': '0', rect: { x: 0, y: 0, width: 174, height: 48 } }),
        },
      }),
      css,
      baselineDir: tempDir(),
      writeCurrent: (file, buffer) => written.push({ file, buffer }),
    });

    expect(written).toEqual([]);
    const crops = result.checks.filter((check) => check.name === 'Baseline crops');
    expect(crops).toHaveLength(1);
    expect(crops[0].status).toBe('skip');
    expect(crops[0].detail).toContain('magical-today-controls');
  });

  it('leaves the page as found, with no probe sheet and no emulated media', async () => {
    const session = fakeSession();

    await runMagicalCssCheck({ session, css, baselineDir: tempDir() });

    const methods = session.calls.map((call) => call.method);
    expect(methods).toContain('Emulation.clearDeviceMetricsOverride');
    expect(session.calls.at(-1).method).toBe('Emulation.setEmulatedMedia');
    expect(session.calls.at(-1).params.features).toEqual([]);
  });
});

describe('recording the Magical baseline', () => {
  const withCrop = () =>
    fakeSession({
      measures: {
        todayGroup: one({ 'flex-shrink': '0', rect: { x: 0, y: 0, width: 174, height: 48 } }),
      },
    });

  it('writes the crop and refuses to replace it without adoption', async () => {
    const dir = tempDir();

    const first = await recordMagicalCssBaselines({
      session: withCrop(),
      css,
      baselineDir: dir,
    });
    expect(first.exitCode).toBe(0);
    expect(first.written.map((entry) => entry.name)).toEqual(['magical-today-controls']);
    expect(fs.readFileSync(path.join(dir, 'magical-today-controls.png'), 'utf8')).toBe('crop');

    fs.writeFileSync(path.join(dir, 'magical-today-controls.png'), 'older');
    const refused = await recordMagicalCssBaselines({
      session: withCrop(),
      css,
      baselineDir: dir,
    });
    expect(refused.exitCode).toBe(1);
    expect(fs.readFileSync(path.join(dir, 'magical-today-controls.png'), 'utf8')).toBe('older');

    const adopted = await recordMagicalCssBaselines({
      session: withCrop(),
      css,
      baselineDir: dir,
      adopt: true,
    });
    expect(adopted.exitCode).toBe(0);
    expect(fs.readFileSync(path.join(dir, 'magical-today-controls.png'), 'utf8')).toBe('crop');
  });
});
