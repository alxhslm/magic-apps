/**
 * css-visual.mjs
 *
 * Shared machinery for the injected-CSS visual checks: driving one app's production stylesheet
 * into a live Google page, reading the computed styles of the elements a rule owns, cropping a
 * stable region and comparing it with the baseline kept outside the repo.
 *
 * The container's Chromium holds plain Gmail and Calendar, with no app over them, so each pass
 * injects the sheet the app would inject and removes it again afterwards. Everything else the
 * page came with (viewport metrics, colour scheme) is put back at the end of the check too. The
 * sheet goes in as a style element appended after Google's own, which is the same shape as
 * Magimail's late injection; the app's earlier user-origin insertCSS is not reachable over CDP.
 *
 * The page sits in a tab of the container's browser, which hides every tab but one. A hidden tab
 * neither lays out to an emulated viewport nor paints a settled crop, so the check brings its page
 * to the front for the pass and the driver puts the original tab back afterwards. Transitions
 * never advance reliably while a tab is hidden, which is why the probe sheet also switches
 * transitions and animations off, so a computed style is the value the sheet sets rather than the
 * start of a transition. The production sheet's matches and values are untouched by that.
 */
import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';

/** Where the baselines live on the box: a fixed host path, outside the repo. */
export const DEFAULT_BASELINE_DIR = '/var/lib/canary-box/css-baseline';

/** The viewport every pass runs under, so a crop is a property of the stylesheet and not the window. */
export const CSS_VIEWPORT = { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false };

/** The style element a pass writes, and deletes afterwards. */
const STYLE_ELEMENT_ID = 'canary-css-probe';

/** The subframe pass's style element, deleted from the child frame afterwards. */
const SUBFRAME_STYLE_ELEMENT_ID = 'canary-css-subframe-probe';

/**
 * Switches transitions and animations off for the length of one pass. A hidden tab leaves a
 * transitioned property at its start value, and the container's page may be hidden in any case;
 * with these off, the computed value is the one the production rule sets. A screenshot taken under
 * the same sheet is likewise a settled render.
 */
const PROBE_SETTLE_CSS =
  '\n*, *::before, *::after { transition: none !important; animation: none !important; }\n';

/** Selectors whose match means the element is still worth measuring in a subframe. */
export const SUBFRAME_ELEMENTS =
  'img, video, canvas, svg, [style*="background-image"], [style*="background:"]';

const noop = () => {};

/** Waits between a viewport or colour-scheme change and reading layout. */
export function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// In-page expressions
// ---------------------------------------------------------------------------

/**
 * Builds the expression that puts one sheet into the top document.
 *
 * The first line is a marker, so a stub CDP endpoint in a test can answer it without a browser.
 */
export function buildApplyExpression(css) {
  return `(() => { /* canary-css-apply */
  const id = ${JSON.stringify(STYLE_ELEMENT_ID)};
  let style = document.getElementById(id);
  if (!style) {
    style = document.createElement('style');
    style.id = id;
    (document.head || document.documentElement).appendChild(style);
  }
  style.textContent = ${JSON.stringify(`${css}${PROBE_SETTLE_CSS}`)};
  document.documentElement.getBoundingClientRect();
  return style.sheet ? style.sheet.cssRules.length : 0;
})()`;
}

/** Builds the expression that removes the pass's sheet again. */
export function buildClearExpression() {
  return `(() => { /* canary-css-clear */
  for (const id of ${JSON.stringify([STYLE_ELEMENT_ID, SUBFRAME_STYLE_ELEMENT_ID])}) {
    const style = document.getElementById(id);
    if (style) style.remove();
  }
  return true;
})()`;
}

/**
 * Builds the expression that reads computed styles for a set of probes.
 *
 * A probe is `{ key, selector, properties, all, limit, pseudo, parentProperties, matches, rect }`:
 * `all` reads every match (up to `limit`), `pseudo` reads a pseudo-element, `parentProperties`
 * reads the same properties off the parent, `matches` records whether the element matches a
 * second selector, and `rect` records its box. A probe with `canvas: true` reads the system
 * `Canvas` colour off a temporary element instead of a selector. Nothing but property values,
 * counts and boxes leaves the page.
 */
export function buildMeasureExpression(probes) {
  return `(() => { /* canary-css-measure */
  const probes = ${JSON.stringify(probes)};
  const out = {};
  for (const probe of probes) {
    if (probe.canvas) {
      const reference = document.createElement('div');
      reference.style.cssText = 'position:absolute;visibility:hidden;background-color:Canvas';
      document.documentElement.appendChild(reference);
      const value = window.getComputedStyle(reference).backgroundColor;
      reference.remove();
      out[probe.key] = { count: 1, styles: [{ 'background-color': value }] };
      continue;
    }
    let elements;
    try {
      elements = Array.prototype.slice.call(document.querySelectorAll(probe.selector));
    } catch (err) {
      out[probe.key] = { count: 0, error: String(err), styles: [] };
      continue;
    }
    const chosen = probe.all ? elements.slice(0, probe.limit || 40) : elements.slice(0, 1);
    out[probe.key] = {
      count: elements.length,
      styles: chosen.map((el) => {
        const style = window.getComputedStyle(el, probe.pseudo || null);
        const entry = {};
        for (const prop of probe.properties || []) entry[prop] = style.getPropertyValue(prop);
        for (const prop of probe.parentProperties || []) {
          entry['parent-' + prop] = el.parentElement
            ? window.getComputedStyle(el.parentElement).getPropertyValue(prop)
            : '';
        }
        if (probe.matches) entry.matches = el.matches(probe.matches);
        if (probe.rect) {
          const box = el.getBoundingClientRect();
          entry.rect = { x: box.x, y: box.y, width: box.width, height: box.height };
        }
        return entry;
      }),
    };
  }
  return out;
})()`;
}

/**
 * Builds the expression that reports the inbox rows and whether Gmail marks each one as an ad.
 *
 * A row counts as an ad row when the row or a descendant carries an `aria-label`, `data-tooltip`
 * or `title` naming `Ad` or `Sponsored` as a word. The word boundary is the point: "Mark as
 * unread" contains the letters "ad" and a bare substring match is the bug that once hid every
 * inbox row. Nothing about a row's subject, sender or snippet is read.
 */
export function buildAdRowExpression() {
  return `(() => { /* canary-css-ads */
  const adWord = /(?:^|[^a-z])(ad|sponsored)(?:[^a-z]|$)/i;
  const isAdRow = (row) => {
    const candidates = [row, ...row.querySelectorAll('[aria-label], [data-tooltip], [title]')];
    for (const el of candidates) {
      for (const attr of ['aria-label', 'data-tooltip', 'title']) {
        const value = el.getAttribute(attr);
        if (value && adWord.test(value)) return true;
      }
    }
    return false;
  };
  const rows = Array.from(document.querySelectorAll('tr[role="row"]'));
  return {
    count: rows.length,
    rows: rows.map((row) => ({ ad: isAdRow(row), display: window.getComputedStyle(row).display })),
  };
})()`;
}

/** Builds the expression that counts the elements a subframe sheet could be measuring in a frame. */
export function buildSubframeCountExpression() {
  return `(() => { /* canary-css-subframe-count */
  return document.querySelectorAll(${JSON.stringify(SUBFRAME_ELEMENTS)}).length;
})()`;
}

// ---------------------------------------------------------------------------
// Talking to the page
// ---------------------------------------------------------------------------

/**
 * Runs one `Runtime.evaluate`, returning `{ value }` or the transport error the driver reports.
 *
 * `contextId` names an execution context in a child frame; without it the top document answers.
 */
export async function evaluate(session, expression, { contextId, logError = noop } = {}) {
  const params = { expression, returnByValue: true, awaitPromise: true };
  if (contextId !== undefined) params.contextId = contextId;
  const reply = await session.send('Runtime.evaluate', params);
  if (reply.transportError) return { transportError: reply.transportError };
  if (reply.result?.exceptionDetails) {
    const details = reply.result.exceptionDetails;
    logError(`✗ In-page evaluation failed: ${details.exception?.description || details.text}`);
    return { transportError: 'cdp-socket' };
  }
  const value = reply.result?.result?.value;
  if (value === undefined) {
    logError('✗ The page answered the evaluation with nothing');
    return { transportError: 'cdp-socket' };
  }
  return { value };
}

/** Audits `Emulation.*` reply shapes: none of these commands answers with a value. */
function empty(reply) {
  return reply.transportError ? { transportError: reply.transportError } : {};
}

/**
 * Sets the fixed viewport metrics every pass runs under and waits for the reflow to settle.
 *
 * `dontSetVisibleSize` keeps Chromium from resizing the container's own window to the emulated
 * size, which a hidden tab never lays out for and which clearing the override does not undo. The
 * page has to be in front for its layout to follow the metrics; `bringToFront` puts it there.
 */
export async function setViewport(session, viewport = CSS_VIEWPORT) {
  const reply = empty(
    await session.send('Emulation.setDeviceMetricsOverride', {
      ...viewport,
      dontSetVisibleSize: true,
    }),
  );
  if (reply.transportError) return reply;
  // The page reflows to the new metrics after the override lands.
  await delay(300);
  return {};
}

/** Brings the target's tab to the front, which a tab has to be for its layout to follow metrics. */
export async function bringToFront(session) {
  return empty(await session.send('Page.bringToFront', {}));
}

/** Clears the viewport override, putting the page back under the container's own window. */
export async function clearViewport(session) {
  return empty(await session.send('Emulation.clearDeviceMetricsOverride', {}));
}

/** Emulates one colour scheme, since the app drives the page's appearance from the system's. */
export async function emulateColourScheme(session, scheme) {
  return empty(
    await session.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: scheme }],
    }),
  );
}

/** Clears the emulated media features. */
export async function clearEmulatedMedia(session) {
  return empty(await session.send('Emulation.setEmulatedMedia', { features: [] }));
}

/** Injects one sheet into the top document. */
export async function applySheet(session, css, { logError } = {}) {
  return evaluate(session, buildApplyExpression(css), { logError });
}

/** Removes the pass's sheets from the document it is given. */
export async function clearSheet(session, { contextId } = {}) {
  const reply = await evaluate(session, buildClearExpression(), { contextId });
  return reply.transportError ? reply : {};
}

/** Reads computed styles for a probe list from the top document, or a child frame's context. */
export async function readStyles(session, probes, { contextId, logError } = {}) {
  return evaluate(session, buildMeasureExpression(probes), { contextId, logError });
}

/** Reads the inbox rows and their ad markers from the mail page. */
export async function readAdRows(session, { logError } = {}) {
  return evaluate(session, buildAdRowExpression(), { logError });
}

/**
 * Captures one cropped screenshot of the top document.
 *
 * The clip is rounded to whole pixels so the same layout produces the same bytes whatever
 * fraction the element's box carries.
 */
export async function captureCrop(session, rect) {
  const clip = {
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
    scale: 1,
  };
  if (clip.width < 1 || clip.height < 1) return { transportError: 'crop-empty' };
  const reply = await session.send('Page.captureScreenshot', { format: 'png', clip });
  if (reply.transportError) return { transportError: reply.transportError };
  const data = reply.result?.data;
  if (!data) return { transportError: 'cdp-socket' };
  return { buffer: Buffer.from(data, 'base64') };
}

/**
 * Finds a live http(s) child frame the subframe sheet has something to measure in.
 *
 * The app injects the subframe sheet into every non-main frame, so a child frame Google loads on
 * the page is the right place for the subframe rules. A frame with none of the elements the
 * sheet styles (an empty helper frame) is skipped; `null` means no frame could be measured.
 */
export async function findSubframeContext(session) {
  const tree = await session.send('Page.getFrameTree', {});
  if (tree.transportError) return { transportError: tree.transportError };
  const frames = tree.result?.frameTree?.childFrames ?? [];

  for (const child of frames) {
    const url = child.frame?.url ?? '';
    if (!url.startsWith('https://') && !url.startsWith('http://')) continue;
    const world = await session.send('Page.createIsolatedWorld', {
      frameId: child.frame.id,
      worldName: 'canary-css-probe',
    });
    if (world.transportError) return { transportError: world.transportError };
    const contextId = world.result?.executionContextId;
    if (contextId === undefined) continue;
    const count = await evaluate(session, buildSubframeCountExpression(), { contextId });
    if (count.transportError) return { transportError: count.transportError };
    if (count.value > 0) return { contextId };
  }
  return { contextId: null };
}

// ---------------------------------------------------------------------------
// Judging computed styles
// ---------------------------------------------------------------------------

/** Reads a probe's first style entry, or null when the probe matched nothing. */
export function first(measured, key) {
  return measured?.[key]?.styles?.[0] ?? null;
}

/** Reads a probe's style entries, empty when it matched nothing. */
export function entries(measured, key) {
  return measured?.[key]?.styles ?? [];
}

/** True when a computed background is fully transparent. */
export function isTransparent(value) {
  return value === 'rgba(0, 0, 0, 0)' || value === 'transparent';
}

function colourParts(value) {
  const match = /^rgba?\(([^)]+)\)$/.exec((value ?? '').trim());
  if (!match) return null;
  const parts = match[1]
    .split(/[\s,/]+/)
    .filter(Boolean)
    .map(Number);
  if (parts.length < 3 || parts.some((n) => Number.isNaN(n))) return null;
  return { r: parts[0], g: parts[1], b: parts[2], a: parts[3] ?? 1 };
}

/** Compares two computed colours by value, so spacing in the serialisation does not matter. */
export function sameColour(left, right) {
  const a = colourParts(left);
  const b = colourParts(right);
  if (!a || !b) return (left ?? '').trim() === (right ?? '').trim();
  return (
    Math.abs(a.r - b.r) < 0.01 &&
    Math.abs(a.g - b.g) < 0.01 &&
    Math.abs(a.b - b.b) < 0.01 &&
    Math.abs(a.a - b.a) < 0.001
  );
}

function filterParts(value) {
  const text = (value ?? '').trim();
  if (!text || text === 'none') return [];
  const parts = [];
  const pattern = /([a-z-]+)\(([^)]*)\)/gi;
  let match;
  while ((match = pattern.exec(text))) {
    const args = match[2]
      .split(/\s+/)
      .filter(Boolean)
      .map((arg) => Number.parseFloat(arg));
    parts.push({ name: match[1].toLowerCase(), args, raw: match[2].trim() });
  }
  return parts;
}

/**
 * Compares two computed filter chains by function name and numeric argument.
 *
 * Chromium serialises a longer decimal with six significant digits, so `contrast(1.176471)` from
 * the stylesheet reads back as `contrast(1.17647)`. Angle and percentage units stay in `raw`;
 * this compares the argument counts and the numbers, which is what the rule decided.
 */
export function filterMatches(computed, expected) {
  const actual = filterParts(computed);
  const want = filterParts(expected);
  if (actual.length !== want.length) return false;
  return actual.every((part, index) => {
    const other = want[index];
    if (part.name !== other.name || part.args.length !== other.args.length) return false;
    return part.args.every((arg, argIndex) => {
      const target = other.args[argIndex];
      if (Number.isNaN(arg) || Number.isNaN(target)) return part.raw === other.raw;
      return Math.abs(arg - target) <= Math.max(1e-3, Math.abs(target) * 1e-3);
    });
  });
}

// ---------------------------------------------------------------------------
// Baselines
// ---------------------------------------------------------------------------

/** The file one named baseline lives in. */
export function baselinePath(dir, name) {
  return path.join(dir, `${name}.png`);
}

/**
 * Judges one crop against its baseline.
 *
 * `missing` on the result is the not-judged signal: with no baseline there is nothing to compare
 * against, so the crop is neither a pass nor drift. On a difference the fresh crop is handed to
 * `writeCurrent` (the driver writes it beside the baseline, outside the repo) so both images can
 * be looked at before anything is adopted.
 */
export function judgeBaseline({ dir, name, buffer, description, writeCurrent = noop }) {
  const file = baselinePath(dir, name);
  let baseline;
  try {
    baseline = fs.readFileSync(file);
  } catch {
    baseline = null;
  }
  if (!baseline) {
    return {
      status: 'skip',
      missing: true,
      detail: `${description}: no baseline at ${file}; look at the page, then record it with --record-css-baseline`,
    };
  }
  if (baseline.equals(buffer)) {
    return {
      status: 'pass',
      missing: false,
      detail: `${description}: ${buffer.length} bytes match ${file}`,
    };
  }
  const current = baselinePath(dir, `${name}.now`);
  let saved = '';
  try {
    writeCurrent(current, buffer);
    saved = `; the current crop is written to ${current}`;
  } catch {
    // The detail keeps the difference even when the fresh crop could not be written.
  }
  return {
    status: 'fail',
    missing: false,
    detail: `${description}: differs from ${file} (${buffer.length} bytes against ${baseline.length})${saved}`,
  };
}

/**
 * Writes one baseline crop, refusing to replace an existing one unless the caller adopts it.
 *
 * Replacing a baseline is the deliberate act the CSS drift skill describes: it only means
 * something when someone has looked at both renders and decided the new one is right.
 */
export function writeBaseline({ dir, name, buffer, adopt = false }) {
  const file = baselinePath(dir, name);
  if (fs.existsSync(file) && !adopt) return { ok: false, file, exists: true };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, buffer);
  return { ok: true, file, exists: false };
}
