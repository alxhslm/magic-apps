import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  baselinePath,
  buildAdRowExpression,
  buildApplyExpression,
  buildClearExpression,
  buildMeasureExpression,
  filterMatches,
  findSubframeContext,
  isTransparent,
  judgeBaseline,
  sameColour,
  writeBaseline,
} from './css-visual.mjs';

const restore =
  'saturate(0.909091) contrast(1.176471) brightness(0.833333) hue-rotate(180deg) invert(1)';

/** The serialisation Chromium hands back for the same filter: six significant digits. */
const restoreComputed =
  'saturate(0.909091) contrast(1.17647) brightness(0.833333) hue-rotate(180deg) invert(1)';

describe('comparing computed filters', () => {
  it('accepts the same chain with Chromium’s shorter decimal', () => {
    expect(filterMatches(restoreComputed, restore)).toBe(true);
  });

  it('accepts none against none and refuses a chain where none was expected', () => {
    expect(filterMatches('none', 'none')).toBe(true);
    expect(filterMatches('none', restore)).toBe(false);
    expect(filterMatches(restoreComputed, 'none')).toBe(false);
  });

  it('refuses a chain with a different order or a different function', () => {
    expect(filterMatches('invert(1) hue-rotate(180deg)', 'hue-rotate(180deg) invert(1)')).toBe(
      false,
    );
    expect(filterMatches('invert(0.9) hue-rotate(180deg)', 'invert(1) hue-rotate(180deg)')).toBe(
      false,
    );
  });
});

describe('comparing computed colours', () => {
  it('compares by value rather than by spacing', () => {
    expect(sameColour('rgb(26, 26, 26)', 'rgb(26,26,26)')).toBe(true);
    expect(sameColour('rgba(128, 128, 128, 0.3)', 'rgba(128, 128, 128, 0.30)')).toBe(true);
    expect(sameColour('rgb(26, 26, 26)', 'rgb(27, 26, 26)')).toBe(false);
    expect(sameColour('rgba(128, 128, 128, 0.3)', 'rgba(128, 128, 128, 0.55)')).toBe(false);
  });

  it('knows a transparent background', () => {
    expect(isTransparent('rgba(0, 0, 0, 0)')).toBe(true);
    expect(isTransparent('transparent')).toBe(true);
    expect(isTransparent('rgb(255, 255, 255)')).toBe(false);
  });
});

describe('the in-page expressions', () => {
  it('marks each expression so a stub endpoint can answer without a browser', () => {
    expect(buildApplyExpression('body { color: red }')).toContain('canary-css-apply');
    expect(buildClearExpression()).toContain('canary-css-clear');
    expect(buildMeasureExpression([{ key: 'a', selector: 'html' }])).toContain(
      'canary-css-measure',
    );
    expect(buildAdRowExpression()).toContain('canary-css-ads');
  });

  it('carries the production sheet and switches transitions off while it is in', () => {
    const expression = buildApplyExpression('body { color: red }');
    expect(expression).toContain('body { color: red }');
    expect(expression).toContain('transition: none !important');
  });

  it('asks the page only for the properties a probe names', () => {
    const expression = buildMeasureExpression([
      { key: 'banner', selector: 'header[role="banner"]', properties: ['display'] },
    ]);
    expect(expression).toContain('header[role=\\"banner\\"]');
    expect(expression).toContain('getPropertyValue');
  });
});

/** A CDP session shaped like `createPageSession`, answering only what the helper sends. */
function fakeSession({ tree, counts }) {
  return {
    async send(method, params = {}) {
      if (method === 'Page.getFrameTree') return { result: { frameTree: tree } };
      if (method === 'Page.createIsolatedWorld') {
        return { result: { executionContextId: counts[params.frameId]?.contextId ?? 1 } };
      }
      if (method === 'Runtime.evaluate') {
        const frame = Object.values(counts).find((entry) => entry.contextId === params.contextId);
        return { result: { result: { value: frame?.count ?? 0 } } };
      }
      return { result: {} };
    },
  };
}

describe('finding a subframe to measure', () => {
  const frame = (id, url) => ({ frame: { id, url } });

  it('skips non-document frames and frames with nothing to style', async () => {
    const session = fakeSession({
      tree: {
        frame: { id: 'main', url: 'https://mail.google.com/' },
        childFrames: [
          frame('blank', 'about:blank'),
          frame('empty', 'https://mail.google.com/mail/_/bscframe'),
          frame('widget', 'https://ogs.google.com/u/0/widget/app'),
        ],
      },
      counts: {
        blank: { count: 0 },
        empty: { count: 0 },
        widget: { contextId: 7, count: 3 },
      },
    });

    expect(await findSubframeContext(session)).toEqual({ contextId: 7 });
  });

  it('reports no context when every child frame is empty', async () => {
    const session = fakeSession({
      tree: {
        frame: { id: 'main', url: 'https://mail.google.com/' },
        childFrames: [frame('empty', 'https://mail.google.com/mail/_/bscframe')],
      },
      counts: { empty: { count: 0 } },
    });

    expect(await findSubframeContext(session)).toEqual({ contextId: null });
  });
});

describe('baselines kept outside the repo', () => {
  const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'canary-css-visual-test-'));

  it('reports a missing baseline as not judged and writes nothing', () => {
    const written = [];
    const verdict = judgeBaseline({
      dir: dir(),
      name: 'magimail-lockup-dark',
      buffer: Buffer.from('now'),
      description: 'the lockup',
      writeCurrent: (file, buffer) => written.push({ file, buffer }),
    });

    expect(verdict.status).toBe('skip');
    expect(verdict.missing).toBe(true);
    expect(verdict.detail).toContain('--record-css-baseline');
    expect(written).toEqual([]);
  });

  it('passes a matching crop', () => {
    const target = dir();
    fs.writeFileSync(baselinePath(target, 'crop'), Buffer.from('same'));

    const verdict = judgeBaseline({
      dir: target,
      name: 'crop',
      buffer: Buffer.from('same'),
      description: 'a crop',
    });

    expect(verdict.status).toBe('pass');
    expect(verdict.missing).toBe(false);
  });

  it('fails a differing crop without replacing the baseline', () => {
    const target = dir();
    fs.writeFileSync(baselinePath(target, 'crop'), Buffer.from('old'));
    const written = [];

    const verdict = judgeBaseline({
      dir: target,
      name: 'crop',
      buffer: Buffer.from('new'),
      description: 'a crop',
      writeCurrent: (file, buffer) => written.push({ file, buffer }),
    });

    expect(verdict.status).toBe('fail');
    expect(written).toHaveLength(1);
    expect(written[0].file).toBe(path.join(target, 'crop.now.png'));
    expect(fs.readFileSync(baselinePath(target, 'crop'), 'utf8')).toBe('old');
  });

  it('refuses to overwrite a baseline unless it is adopted', () => {
    const target = dir();
    const first = writeBaseline({ dir: target, name: 'crop', buffer: Buffer.from('one') });
    expect(first.ok).toBe(true);

    const refused = writeBaseline({ dir: target, name: 'crop', buffer: Buffer.from('two') });
    expect(refused.ok).toBe(false);
    expect(fs.readFileSync(baselinePath(target, 'crop'), 'utf8')).toBe('one');

    const adopted = writeBaseline({
      dir: target,
      name: 'crop',
      buffer: Buffer.from('two'),
      adopt: true,
    });
    expect(adopted.ok).toBe(true);
    expect(fs.readFileSync(baselinePath(target, 'crop'), 'utf8')).toBe('two');
  });
});
