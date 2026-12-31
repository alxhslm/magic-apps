/**
 * magical-css.mjs
 *
 * The injected-stylesheet check for Magical, run against a signed-in Google Calendar page.
 * Magical's production sheet is loaded out of `apps/magical/dist/lib/calendar-css.js`,
 * injected into the live page and removed again; each row asserts the computed styles of the
 * elements one rule group in `apps/magical/src/lib/calendar-css.ts` owns, or compares a stable crop
 * with the baseline kept outside the repo.
 *
 * The transparency rules are left out of judging. They exist to let AppKit vibrancy show through,
 * and a browser driven over CDP has no vibrancy to show; what a transparent background
 * composes against there says nothing about the app. Every other rule group in the sheet is
 * checkable from the page, including the ones that keep a panel opaque.
 */
import { createRequire } from 'node:module';
import { fileURLToPath, URL } from 'node:url';
import { reportResults, withElectronStubbed } from './calendar-sync.mjs';
import {
  applySheet,
  bringToFront,
  captureCrop,
  clearEmulatedMedia,
  clearSheet,
  clearViewport,
  emulateColourScheme,
  entries,
  filterMatches,
  first,
  judgeBaseline,
  readStyles,
  sameColour,
  setViewport,
  writeBaseline,
} from './css-visual.mjs';

const require = createRequire(import.meta.url);
const noop = () => {};

/** The header's production selectors, which most of the base rules are written against. */
const BANNER = 'header[role="banner"]';
const MIDDLE = `${BANNER} > div > div:nth-child(2)`;
const NAV_CLUSTER = `${MIDDLE} > div:first-child`;
const TODAY_GROUP = `${NAV_CLUSTER} div:has(> div > span[data-is-tooltip-wrapper] button)`;
const DATE_HEADING = `${TODAY_GROUP} + div`;
const DATE_PARTS =
  `${DATE_HEADING} div, ` +
  `${NAV_CLUSTER} button[aria-haspopup="menu"] div, ` +
  `${NAV_CLUSTER} button[aria-haspopup="menu"] span`;
const TOOLS_CLUSTER = `${MIDDLE} > div:last-child`;
const TASKS_SWITCHER =
  'div:has(> span[data-is-tooltip-wrapper] > button:is([aria-label^="switch to tasks" i]:lang(en)))';
const SIDE_PANEL = '[data-keeps-details-open]';

/** The pinned side-panel inversion from `DARK_SIDE_PANEL_CSS`. */
const SIDE_PANEL_FILTER =
  'invert(1) hue-rotate(180deg) brightness(1.2) contrast(0.85) saturate(1.1)';

// ---------------------------------------------------------------------------
// Probes
// ---------------------------------------------------------------------------

const BASE_PROBES = [
  { key: 'banner', selector: BANNER, properties: ['display'] },
  { key: 'main', selector: 'div[role="main"]', properties: ['display'] },
  { key: 'grids', selector: '[role="grid"]', properties: ['display'], all: true, limit: 10 },
  { key: 'launcher', selector: '#gbwa', properties: ['display'] },
  {
    key: 'chromeAlerts',
    selector: 'div[role="alert"]:has(a[href*="google.com/chrome"])',
    properties: ['display'],
    all: true,
  },
  {
    key: 'appDialogs',
    selector: 'div[role="dialog"]:has(a[href*="play.google.com"])',
    properties: ['display'],
    all: true,
  },
  {
    key: 'bannerDivs',
    selector: `${BANNER} > div`,
    properties: ['min-width', 'max-width'],
    all: true,
  },
  {
    key: 'firstChildren',
    selector: `${BANNER} > div > div:first-child`,
    properties: ['flex-grow'],
    all: true,
  },
  {
    key: 'middle',
    selector: MIDDLE,
    properties: ['min-width', 'flex', 'display'],
    all: true,
  },
  {
    key: 'navCluster',
    selector: NAV_CLUSTER,
    properties: ['min-width', 'flex', 'display', 'overflow'],
    all: true,
  },
  {
    key: 'todayGroup',
    selector: TODAY_GROUP,
    properties: ['flex-shrink'],
    all: true,
    rect: true,
  },
  {
    key: 'dateHeading',
    selector: DATE_HEADING,
    properties: ['min-width', 'flex', 'overflow'],
    all: true,
    rect: true,
  },
  {
    key: 'dateParts',
    selector: DATE_PARTS,
    properties: ['max-width', 'overflow', 'text-overflow', 'white-space'],
    all: true,
    limit: 20,
  },
  { key: 'tools', selector: TOOLS_CLUSTER, properties: ['flex-shrink'], all: true },
  {
    key: 'lastChildren',
    selector: `${BANNER} > div > div:last-child`,
    properties: ['flex-shrink', 'padding-right'],
    all: true,
  },
  {
    key: 'search',
    selector: `${BANNER} [role="search"]`,
    properties: ['min-width', 'flex-shrink'],
    all: true,
  },
  {
    key: 'formSearch',
    selector: 'form[role="search"]',
    properties: ['min-width', 'flex-shrink'],
    all: true,
  },
];

const NARROW_PROBES = [
  { key: 'main', selector: 'div[role="main"]', properties: ['display'] },
  { key: 'grids', selector: '[role="grid"]', properties: ['display'], all: true, limit: 10 },
  { key: 'banner', selector: BANNER, properties: ['display'] },
  { key: 'dateHeading', selector: DATE_HEADING, properties: ['overflow'], all: true, rect: true },
  {
    key: 'dateParts',
    selector: DATE_PARTS,
    properties: ['max-width', 'overflow', 'text-overflow', 'white-space'],
    all: true,
    limit: 20,
  },
  {
    key: 'sidePanel',
    selector: `${SIDE_PANEL}:not(:has(iframe))`,
    properties: ['display'],
    all: true,
    limit: 10,
  },
  {
    key: 'sidePanelFrame',
    selector: `${SIDE_PANEL}:has(iframe)`,
    properties: ['display'],
    all: true,
    limit: 10,
  },
  {
    key: 'tasksSwitcher',
    selector: TASKS_SWITCHER,
    properties: ['display'],
    all: true,
    limit: 5,
  },
  { key: 'tablist', selector: '[role="tablist"]', properties: ['display'], all: true, limit: 5 },
];

const DARK_PROBES = [
  { key: 'canvas', canvas: true },
  { key: 'html', selector: 'html', properties: ['filter'] },
  { key: 'body', selector: 'body', properties: ['filter'] },
  {
    key: 'dialogs',
    selector: 'div[role="dialog"]',
    properties: ['background-color'],
    all: true,
    limit: 10,
  },
  {
    key: 'menus',
    selector: 'div[role="menu"]',
    properties: ['background-color'],
    all: true,
    limit: 10,
  },
  {
    key: 'listboxes',
    selector: 'div[role="listbox"]',
    properties: ['background-color'],
    all: true,
    limit: 10,
  },
  {
    key: 'settings',
    selector: 'div[role="region"]:is([aria-label*="settings" i]:lang(en))',
    properties: ['background-color'],
    all: true,
    limit: 5,
  },
  {
    key: 'sidePanel',
    selector: `${SIDE_PANEL}:has(iframe):not(:has([role="tablist"]))`,
    properties: ['filter'],
    all: true,
    limit: 10,
  },
  {
    key: 'selectedTasksTab',
    selector: '[role="tab"][aria-selected="true"][aria-label="Tasks" i]:lang(en)',
    properties: ['display'],
    all: true,
    limit: 5,
  },
  { key: 'editorTitle', selector: '#xTiIn', properties: ['display'], all: true, limit: 1 },
  {
    key: 'editorHeaderRows',
    selector: `${BANNER} > div > div`,
    properties: ['justify-content', 'gap'],
    all: true,
    limit: 10,
  },
];

// ---------------------------------------------------------------------------
// Loading the production sheet
// ---------------------------------------------------------------------------

/**
 * Where Magical's stylesheet builder sits under `apps/magical/dist`, relative to the app.
 */
export const MAGICAL_CSS_DIST = 'lib/calendar-css.js';

/** Loads Magical's production stylesheet builders out of its build. */
export function loadMagicalCss() {
  try {
    return withElectronStubbed(() =>
      require(
        fileURLToPath(new URL(`../../../apps/magical/dist/${MAGICAL_CSS_DIST}`, import.meta.url)),
      ),
    );
  } catch (err) {
    throw new Error(
      [
        `✗ Cannot load the Calendar stylesheet from apps/magical/dist/${MAGICAL_CSS_DIST}`,
        '  Build the app first: pnpm --filter magical run build',
        `  ${err.message}`,
      ].join('\n'),
      { cause: err },
    );
  }
}

// ---------------------------------------------------------------------------
// Judging
// ---------------------------------------------------------------------------

function row(name, status, detail) {
  return { name, status, detail };
}

function judgePageState(measured) {
  const banner = first(measured, 'banner');
  const main = first(measured, 'main');
  const grids = entries(measured, 'grids');
  const problems = [];
  if (!measured.banner?.count || banner?.display === 'none')
    problems.push('the header is missing or hidden');
  if (!measured.main?.count || main?.display === 'none')
    problems.push('the main region is missing or hidden');
  if (grids.length === 0) problems.push('no calendar grid is on the page');
  else if (grids.some((grid) => grid.display === 'none'))
    problems.push('a calendar grid is hidden');
  if (problems.length > 0) {
    return {
      ok: false,
      detail: `the calendar page is not a loaded week view: ${problems.join('; ')}`,
    };
  }
  return { ok: true, detail: `the calendar is loaded: header, main and ${grids.length} grid(s)` };
}

function judgeLauncher(measured) {
  const launcher = first(measured, 'launcher');
  if (!measured.launcher?.count) {
    return row(
      'Apps launcher',
      'fail',
      '#gbwa is not on the page; the launcher rule matched nothing',
    );
  }
  if (launcher?.display !== 'none') {
    return row(
      'Apps launcher',
      'fail',
      `#gbwa is ${launcher?.display} with the sheet in; the launcher is showing`,
    );
  }
  return row('Apps launcher', 'pass', 'the Google apps launcher is hidden');
}

function judgeDownloadBanners(measured) {
  const alerts = entries(measured, 'chromeAlerts');
  const dialogs = entries(measured, 'appDialogs');
  const all = [...alerts, ...dialogs];
  if (all.length === 0) {
    return row(
      'Download banners',
      'skip',
      'no browser-download or app-install banner is on the page',
    );
  }
  const visible = all.filter((style) => style.display !== 'none');
  if (visible.length > 0) {
    return row(
      'Download banners',
      'fail',
      `${visible.length} download banner(s) are visible with the sheet in`,
    );
  }
  return row('Download banners', 'pass', `${all.length} download banner(s) are hidden`);
}

function allHave(measured, key, expectations) {
  const styles = entries(measured, key);
  if (styles.length === 0) return { count: 0, problems: [] };
  const problems = [];
  for (const style of styles) {
    for (const [property, expected] of Object.entries(expectations)) {
      if (style[property] !== expected) {
        problems.push(`${key} ${property} is "${style[property] ?? ''}" instead of "${expected}"`);
        break;
      }
    }
  }
  return { count: measured[key]?.count ?? 0, problems };
}

function judgeBannerLayout(measured) {
  const rules = [
    ['bannerDivs', { 'min-width': '0px', 'max-width': '100%' }],
    ['firstChildren', { 'flex-grow': '0' }],
    ['middle', { 'min-width': '0px', flex: '1 1 auto', display: 'flex' }],
    ['navCluster', { 'min-width': '0px', flex: '0 1 auto', display: 'flex', overflow: 'hidden' }],
    ['todayGroup', { 'flex-shrink': '0' }],
    ['dateHeading', { 'min-width': '0px', flex: '0 1 auto', overflow: 'hidden' }],
    [
      'dateParts',
      {
        'max-width': '100%',
        overflow: 'hidden',
        'text-overflow': 'ellipsis',
        'white-space': 'nowrap',
      },
    ],
    ['tools', { 'flex-shrink': '0' }],
    ['lastChildren', { 'flex-shrink': '0', 'padding-right': '16px' }],
    ['search', { 'min-width': '0px', 'flex-shrink': '1' }],
    ['formSearch', { 'min-width': '0px', 'flex-shrink': '1' }],
  ];

  const problems = [];
  let observed = 0;
  for (const [key, expectations] of rules) {
    if (!measured[key]?.count) {
      problems.push(`${key} matched nothing on the page`);
      continue;
    }
    const result = allHave(measured, key, expectations);
    observed += result.count;
    problems.push(...result.problems);
  }
  if (problems.length > 0) {
    return row('Banner layout', 'fail', [...new Set(problems)].slice(0, 3).join('; '));
  }
  return row('Banner layout', 'pass', `${observed} header element(s) keep the banner layout rules`);
}

function judgeDateTruncation(measured) {
  const heading = first(measured, 'dateHeading');
  if (!measured.dateHeading?.count) {
    return row(
      'Date heading',
      'fail',
      'no date heading is on the page; the truncation rule matched nothing',
    );
  }
  const parts = entries(measured, 'dateParts');
  const problems = [];
  if (!heading?.rect || heading.rect.width < 1) {
    problems.push('the date heading has no width at the narrow viewport');
  }
  for (const style of parts) {
    if (
      style['max-width'] !== '100%' ||
      style.overflow !== 'hidden' ||
      style['text-overflow'] !== 'ellipsis' ||
      style['white-space'] !== 'nowrap'
    ) {
      problems.push('a date heading child does not truncate with an ellipsis');
      break;
    }
  }
  if (parts.length === 0) problems.push('the date heading holds no text element to truncate');
  if (problems.length > 0) return row('Date heading', 'fail', problems.join('; '));
  return row(
    'Date heading',
    'pass',
    `the date heading stays ${Math.round(heading.rect.width)}px wide at the narrow viewport and its ${parts.length} part(s) truncate with an ellipsis`,
  );
}

function judgeCompanionHidden(measured) {
  const visiblePanels = entries(measured, 'sidePanel');
  const problems = [];
  if (!measured.sidePanel?.count) {
    problems.push('no companion rail element is on the page');
  } else if (visiblePanels.some((style) => style.display !== 'none')) {
    problems.push(
      `${visiblePanels.filter((style) => style.display !== 'none').length} companion rail element(s) are still visible`,
    );
  }
  const withFrame = entries(measured, 'sidePanelFrame');
  const hiddenFrame = withFrame.filter((style) => style.display === 'none');
  if (hiddenFrame.length > 0) problems.push('a companion panel holding an iframe is hidden');
  if (first(measured, 'main')?.display === 'none') problems.push('the main region is hidden');
  if (first(measured, 'banner')?.display === 'none') problems.push('the header is hidden');
  if (problems.length > 0) return row('Companion rail hidden', 'fail', problems.join('; '));
  return row(
    'Companion rail hidden',
    'pass',
    `hid ${visiblePanels.length} companion rail element(s) and left the header and grid visible`,
  );
}

function judgeTasksSwitcher(measured) {
  if (!measured.tasksSwitcher?.count) {
    return row(
      'Tasks switcher hidden',
      'fail',
      'the Calendar/Tasks switcher is not on the page; the switcher rule matched nothing',
    );
  }
  const visible = entries(measured, 'tasksSwitcher').filter((style) => style.display !== 'none');
  if (visible.length > 0) {
    return row(
      'Tasks switcher hidden',
      'fail',
      `${visible.length} switcher container(s) are still visible`,
    );
  }
  const tablists = entries(measured, 'tablist');
  const hiddenTablists = tablists.filter((style) => style.display === 'none');
  if (hiddenTablists.length > 0) {
    return row(
      'Tasks switcher hidden',
      'fail',
      'the companion rail tablist is hidden with the switcher',
    );
  }
  return row(
    'Tasks switcher hidden',
    'pass',
    `hid ${measured.tasksSwitcher.count} switcher container(s) and left the ${tablists.length} rail tablist(s) visible`,
  );
}

function judgeNotFiltered(measured) {
  const problems = [];
  if (first(measured, 'html')?.filter !== 'none') {
    problems.push(`html filter is "${first(measured, 'html')?.filter ?? ''}"`);
  }
  if (first(measured, 'body')?.filter !== 'none') {
    problems.push(`body filter is "${first(measured, 'body')?.filter ?? ''}"`);
  }
  if (problems.length > 0) return row('Page not filtered', 'fail', problems.join('; '));
  return row(
    'Page not filtered',
    'pass',
    'neither html nor body is filtered, so Google Calendar keeps its own palette',
  );
}

function judgeOpaquePanels(measured) {
  const canvas = first(measured, 'canvas')?.['background-color'] ?? '';
  const panels = [
    ['dialogs', 'dialog(s)'],
    ['menus', 'menu(s)'],
    ['listboxes', 'listbox(es)'],
    ['settings', 'settings region(s)'],
  ];
  const observed = panels.filter(([key]) => (measured[key]?.count ?? 0) > 0);
  if (observed.length === 0) {
    return row(
      'Opaque panels',
      'skip',
      'no dialog, menu, listbox or settings region is on the page',
    );
  }
  const wrong = observed.flatMap(([key, label]) =>
    entries(measured, key)
      .filter((style) => !sameColour(style['background-color'], canvas))
      .map((style) => `${label} is ${style['background-color']} instead of Canvas (${canvas})`),
  );
  if (wrong.length > 0) return row('Opaque panels', 'fail', wrong.slice(0, 3).join('; '));
  return row(
    'Opaque panels',
    'pass',
    observed.map(([key, label]) => `${measured[key].count} ${label}`).join(', ') +
      ` keep the Canvas colour (${canvas})`,
  );
}

function judgeSidePanelInvert(measured) {
  if (!measured.sidePanel?.count) {
    return row(
      'Side-panel inversion',
      'skip',
      'no companion panel holding an iframe is open on the calendar; opening one needs a click this check does not make',
    );
  }
  if (measured.selectedTasksTab?.count) {
    return row(
      'Side-panel inversion',
      'skip',
      'the Tasks route is selected, which is the case the filter excludes',
    );
  }
  const wrong = entries(measured, 'sidePanel').filter(
    (style) => !filterMatches(style.filter, SIDE_PANEL_FILTER),
  );
  if (wrong.length > 0) {
    return row(
      'Side-panel inversion',
      'fail',
      `${wrong.length} side-panel element(s) have filter "${wrong[0].filter}"`,
    );
  }
  return row(
    'Side-panel inversion',
    'pass',
    `${measured.sidePanel.count} side-panel element(s) carry the production inversion`,
  );
}

function judgeExcludedTransparency() {
  return row(
    'Transparency rules',
    'skip',
    'excluded: the transparency rules let AppKit vibrancy through, which a browser driven over CDP does not have',
  );
}

function judgeEditor(measured, editorPresent) {
  if (!editorPresent) {
    return row(
      'Event editor header',
      'skip',
      'no event editor is open on the calendar page; opening one needs a click this check does not make',
    );
  }
  const rows = entries(measured, 'editorHeaderRows');
  const wrong = rows.filter(
    (style) => style['justify-content'] !== 'flex-start' || style.gap !== '10px',
  );
  if (rows.length === 0 || wrong.length > 0) {
    return row(
      'Event editor header',
      'fail',
      `the editor header row keeps justify-content "${wrong[0]?.['justify-content'] ?? ''}" and gap "${wrong[0]?.gap ?? ''}"`,
    );
  }
  return row(
    'Event editor header',
    'pass',
    `${rows.length} editor header row(s) start their controls at flex-start with a 10px gap`,
  );
}

function judgeSubframe(frameCount) {
  if (frameCount === 0) {
    return row(
      'Full-screen Tasks subframe',
      'skip',
      'no full-screen Tasks embed is loaded; opening Tasks needs a click this check does not make',
    );
  }
  return row(
    'Full-screen Tasks subframe',
    'skip',
    `${frameCount} full-screen Tasks embed(s) are loaded, which this check does not evaluate yet`,
  );
}

// ---------------------------------------------------------------------------
// Passes
// ---------------------------------------------------------------------------

async function captureRegion(session, measured, key, name, description) {
  const rect = first(measured, key)?.rect;
  if (!rect) return { name, description, missingRegion: true };
  const shot = await captureCrop(session, rect);
  if (shot.transportError) return { transportError: shot.transportError };
  return { name, description, buffer: shot.buffer };
}

async function countTasksEmbeds(session) {
  const tree = await session.send('Page.getFrameTree', {});
  if (tree.transportError) return { transportError: tree.transportError };
  const frames = tree.result?.frameTree?.childFrames ?? [];
  const count = frames.filter(
    (child) =>
      (child.frame?.url ?? '').startsWith('https://tasks.google.com/') &&
      (child.frame?.url ?? '').includes('/embed/fullscreen/'),
  ).length;
  return { count };
}

/**
 * Runs the passes: the base sheet at the standard viewport, the sheet with the rail and switcher
 * hiding at a narrow viewport, and the dark sheet. The page is left with no probe sheet, its own
 * viewport metrics and no emulated media.
 */
async function runPasses({ session, css, logError = noop }) {
  const checks = [];
  const crops = [];

  try {
    let step = await bringToFront(session);
    if (step.transportError) return { transportError: step.transportError };
    step = await setViewport(session);
    if (step.transportError) return { transportError: step.transportError };
    step = await emulateColourScheme(session, 'light');
    if (step.transportError) return { transportError: step.transportError };

    // --- Base sheet -------------------------------------------------------
    step = await applySheet(
      session,
      css.getCalendarCss({
        transparent: false,
        hideSidebar: false,
        hideTasksTab: false,
        dark: false,
      }),
      { logError },
    );
    if (step.transportError) return { transportError: step.transportError };

    let measured = await readStyles(session, BASE_PROBES, { logError });
    if (measured.transportError) return { transportError: measured.transportError };
    const base = measured.value;

    const state = judgePageState(base);
    if (!state.ok) {
      checks.push(row('Page state', 'skip', state.detail));
      return { state, checks, crops };
    }
    checks.push(row('Page state', 'pass', state.detail));
    checks.push(judgeLauncher(base));
    checks.push(judgeDownloadBanners(base));
    checks.push(judgeBannerLayout(base));

    // The crop is the Today and date-arrow controls. The branding cluster beside them is not
    // cropped because its Calendar icon carries today's date, which would change every day, and
    // the date heading changes with the week on screen.
    const todayControls = await captureRegion(
      session,
      base,
      'todayGroup',
      'magical-today-controls',
      'the Today and date-arrow controls in the header under the base sheet',
    );
    if (todayControls.transportError) return { transportError: todayControls.transportError };
    crops.push(todayControls);

    // --- Narrow viewport with the rail and switcher hiding -----------------
    step = await clearViewport(session);
    if (step.transportError) return { transportError: step.transportError };
    step = await setViewport(session, {
      width: 1024,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });
    if (step.transportError) return { transportError: step.transportError };
    step = await applySheet(
      session,
      css.getCalendarCss({
        transparent: false,
        hideSidebar: true,
        hideTasksTab: true,
        dark: false,
      }),
      { logError },
    );
    if (step.transportError) return { transportError: step.transportError };

    measured = await readStyles(session, NARROW_PROBES, { logError });
    if (measured.transportError) return { transportError: measured.transportError };
    const narrow = measured.value;

    checks.push(judgeDateTruncation(narrow));
    checks.push(judgeCompanionHidden(narrow));
    checks.push(judgeTasksSwitcher(narrow));

    const embeds = await countTasksEmbeds(session);
    if (embeds.transportError) return { transportError: embeds.transportError };
    checks.push(judgeSubframe(embeds.count));

    // --- Dark sheet -------------------------------------------------------
    step = await clearViewport(session);
    if (step.transportError) return { transportError: step.transportError };
    step = await setViewport(session);
    if (step.transportError) return { transportError: step.transportError };
    step = await emulateColourScheme(session, 'dark');
    if (step.transportError) return { transportError: step.transportError };
    step = await applySheet(
      session,
      css.getCalendarCss({
        transparent: true,
        hideSidebar: false,
        hideTasksTab: false,
        dark: true,
      }),
      { logError },
    );
    if (step.transportError) return { transportError: step.transportError };

    measured = await readStyles(session, DARK_PROBES, { logError });
    if (measured.transportError) return { transportError: measured.transportError };
    const dark = measured.value;

    checks.push(judgeNotFiltered(dark));
    checks.push(judgeOpaquePanels(dark));
    checks.push(judgeSidePanelInvert(dark));
    checks.push(judgeExcludedTransparency());
    checks.push(judgeEditor(dark, (dark.editorTitle?.count ?? 0) > 0));

    return { state, checks, crops };
  } finally {
    await clearSheet(session).catch(noop);
    await clearViewport(session).catch(noop);
    await clearEmulatedMedia(session).catch(noop);
  }
}

// ---------------------------------------------------------------------------
// Checking and recording
// ---------------------------------------------------------------------------

/**
 * Runs the Magical stylesheet check.
 *
 * Returns `{ exitCode, checks, reason }` for the driver: 0 when every row passed or skipped, 1
 * when a row failed (drift), and 2 when the page was not judged: no loaded calendar, no CDP page,
 * or a baseline that has never been recorded. A missing baseline sets `baseline-missing` only when
 * nothing failed, so a real failure still outranks it.
 */
export async function runMagicalCssCheck({
  session,
  css,
  baselineDir,
  writeCurrent = noop,
  log = noop,
  logError = noop,
}) {
  const passes = await runPasses({ session, css, logError });
  if (passes.transportError) {
    return { exitCode: 2, checks: [], reason: passes.transportError };
  }
  if (!passes.state.ok) {
    reportResults(passes.checks, log);
    return { exitCode: 2, checks: passes.checks, reason: 'page-not-ready' };
  }

  const checks = [...passes.checks];
  let missingBaseline = false;
  for (const crop of passes.crops) {
    if (crop.missingRegion) {
      checks.push(
        row(
          'Baseline crops',
          'fail',
          `${crop.name}: ${crop.description} is not on the page to crop`,
        ),
      );
      continue;
    }
    const verdict = judgeBaseline({
      dir: baselineDir,
      name: crop.name,
      buffer: crop.buffer,
      description: crop.description,
      writeCurrent,
    });
    if (verdict.missing) missingBaseline = true;
    checks.push(row('Baseline crops', verdict.status, verdict.detail));
  }

  reportResults(checks, log);
  const failed = checks.some((check) => check.status === 'fail');
  return {
    exitCode: failed ? 1 : missingBaseline ? 2 : 0,
    checks,
    reason: failed ? 'drift' : missingBaseline ? 'baseline-missing' : 'passed',
  };
}

/**
 * Records the checked crop as the baseline, refusing to replace one that already exists unless
 * `adopt` is set. Nothing is recorded against a page that is not a loaded calendar, and the image
 * is never printed; only its path and size are.
 */
export async function recordMagicalCssBaselines({
  session,
  css,
  baselineDir,
  adopt = false,
  log = noop,
  logError = noop,
}) {
  const passes = await runPasses({ session, css, logError });
  if (passes.transportError) {
    return { exitCode: 2, checks: [], reason: passes.transportError, written: [] };
  }
  if (!passes.state.ok) {
    return { exitCode: 2, checks: passes.checks, reason: 'page-not-ready', written: [] };
  }

  const checks = [];
  const written = [];
  for (const crop of passes.crops) {
    if (crop.missingRegion) {
      checks.push(
        row(
          'Record baseline',
          'fail',
          `${crop.name}: ${crop.description} is not on the page to crop`,
        ),
      );
      continue;
    }
    const result = writeBaseline({ dir: baselineDir, name: crop.name, buffer: crop.buffer, adopt });
    if (!result.ok) {
      checks.push(
        row(
          'Record baseline',
          'fail',
          `${result.file} already exists; look at both images, then pass --adopt-css-baseline to replace it`,
        ),
      );
      continue;
    }
    checks.push(
      row('Record baseline', 'pass', `wrote ${result.file} (${crop.buffer.length} bytes)`),
    );
    written.push({
      name: crop.name,
      file: result.file,
      description: crop.description,
      bytes: crop.buffer.length,
    });
  }

  reportResults(checks, log);
  const failed = checks.some((check) => check.status === 'fail');
  return {
    exitCode: failed ? 1 : 0,
    checks,
    reason: failed ? 'record-refused' : 'recorded',
    written,
  };
}
