/**
 * magimail-css.mjs
 *
 * The injected-stylesheet check for Magimail, run against a signed-in Gmail page. Magimail's
 * production sheet is loaded out of `apps/magimail/dist/lib/css.js`, injected into the
 * live page and removed again; each row asserts the computed styles of the elements one rule group
 * in `apps/magimail/src/lib/css.ts` and `apps/magimail/src/lib/dark-mode.json` owns, or compares a stable crop
 * with the baseline kept outside the repo.
 *
 * Nothing leaves the page but counts, computed values and pixels of the cropped regions, and no
 * crop holds a timestamp, unread count, avatar, subject or sender. A missing baseline is not
 * judged; the check never writes one itself.
 */
import { createRequire } from 'node:module';
import { fileURLToPath, URL } from 'node:url';
import { reportResults, withElectronStubbed } from './calendar-sync.mjs';
import {
  applySheet,
  bringToFront,
  buildApplyExpression,
  captureCrop,
  clearEmulatedMedia,
  clearSheet,
  clearViewport,
  emulateColourScheme,
  entries,
  evaluate,
  filterMatches,
  findSubframeContext,
  first,
  isTransparent,
  judgeBaseline,
  readAdRows,
  readStyles,
  sameColour,
  setViewport,
  writeBaseline,
} from './css-visual.mjs';

const require = createRequire(import.meta.url);
const noop = () => {};

/** Where the light and dark resets are pinned: `apps/magimail/src/lib/dark-mode.json`, section `main`. */
const DARK_PAGE_FILTER =
  'invert(1) hue-rotate(180deg) brightness(1.2) contrast(0.85) saturate(1.1)';
const DARK_CHROME_TEXT = 'rgb(26, 26, 26)';
const DARK_LOCKUP_CLIP = 'inset(0px 63% 0px 0px)';
const DARK_OVERLAY_CLIP = 'inset(0px 0px 0px 37%)';
const LOCKUP_OVERLAY_IMAGE = 'logo_gmail_lockup_default_1x_r7.png';
const PANEL_WHITE = 'rgb(255, 255, 255)';

/** The base sheet's scrollbar rules, pinned in `getGmailCustomCss`. */
const SCROLLBAR_WIDTH = '8px';
const SCROLLBAR_THUMB = 'rgba(128, 128, 128, 0.3)';

const MONOCHROME_SVG_SELECTOR = [
  '[role="toolbar"] svg',
  '[role="button"] svg',
  '[role="link"] svg',
  '[role="checkbox"] svg',
  '[role="menuitem"] svg',
  '[role="option"] svg',
  '[role="tab"] svg',
  '[aria-label] svg',
  '[data-tooltip] svg',
  '[title] svg',
  'button svg',
  'a svg',
  'div[role="main"] svg',
  'div[role="region"] svg',
].join(', ');

const SUBFRAME_MONOCHROME_SVG_SELECTOR = [
  '[role="toolbar"] svg',
  '[role="button"] svg',
  '[role="link"] svg',
  '[aria-label] svg',
  '[data-tooltip] svg',
  'button svg',
  'a svg',
].join(', ');

const LOCKUP_ANCHOR = 'a:has(> img[src*="logo_gmail_lockup"])';
const SIDE_PANEL_TOGGLE =
  '[role="button"]:is([aria-label="show side panel" i]:lang(en), [aria-label="hide side panel" i]:lang(en))';

// ---------------------------------------------------------------------------
// Probes
// ---------------------------------------------------------------------------

const BASE_PROBES = [
  { key: 'html', selector: 'html', properties: ['background-color', 'filter', 'color-scheme'] },
  { key: 'body', selector: 'body', properties: ['background-color'] },
  { key: 'loading', selector: '#loading', properties: ['background-color'] },
  {
    key: 'navigation',
    selector: 'div[role="navigation"]',
    properties: ['background-color', 'display'],
  },
  { key: 'banner', selector: 'header[role="banner"]', properties: ['background-color', 'display'] },
  {
    key: 'bannerRows',
    selector: 'header[role="banner"] > div',
    properties: ['background-color'],
    all: true,
  },
  { key: 'companion', selector: 'div[role="complementary"]', properties: ['background-color'] },
  {
    key: 'companionLists',
    selector: 'div[role="complementary"] [role="tablist"]',
    properties: ['background-color'],
    all: true,
  },
  {
    key: 'companionTabs',
    selector: 'div[role="complementary"] [role="tab"]',
    properties: ['background-color'],
    all: true,
    limit: 20,
  },
  {
    key: 'decoration',
    selector: 'div.wl:empty, div.wq:empty, div.wp:empty, div.wo:empty, div.wn:empty',
    properties: ['background-color'],
    all: true,
    limit: 20,
  },
  { key: 'main', selector: 'div[role="main"]', properties: ['display'] },
  { key: 'rows', selector: 'tr[role="row"]', properties: ['display'], all: true, limit: 60 },
  { key: 'launcher', selector: '#gbwa', properties: ['display'] },
  {
    key: 'chromeBanners',
    selector: 'div[role="alert"]:has(a[href*="chrome"])',
    properties: ['display'],
    all: true,
  },
  {
    key: 'dialogs',
    selector: 'div[role="dialog"]',
    properties: ['background-color'],
    all: true,
  },
  {
    key: 'quickSettings',
    selector: 'div:is([aria-label="quick settings" i]:lang(en))',
    properties: ['background-color'],
    all: true,
  },
  {
    key: 'openCompanion',
    selector: 'div[role="tabpanel"]:has(iframe)',
    properties: ['background-color'],
    all: true,
  },
  { key: 'scrollbar', selector: 'html', pseudo: '::-webkit-scrollbar', properties: ['width'] },
  {
    key: 'scrollbarTrack',
    selector: 'html',
    pseudo: '::-webkit-scrollbar-track',
    properties: ['background-color'],
  },
  {
    key: 'scrollbarThumb',
    selector: 'html',
    pseudo: '::-webkit-scrollbar-thumb',
    properties: ['background-color'],
  },
  { key: 'lockupAnchor', selector: LOCKUP_ANCHOR, rect: true },
];

const DARK_PROBES = [
  { key: 'root', selector: ':root', properties: ['color-scheme'] },
  { key: 'html', selector: 'html', properties: ['filter', 'color-scheme'] },
  { key: 'body', selector: 'body', properties: ['filter'] },
  {
    key: 'imgs',
    selector: 'img',
    properties: ['filter'],
    all: true,
    limit: 60,
    matches: 'img[src*="cleardot"]',
  },
  {
    key: 'videosCanvases',
    selector: 'video, canvas',
    properties: ['filter'],
    all: true,
    limit: 20,
  },
  {
    key: 'monochromeSvgs',
    selector: MONOCHROME_SVG_SELECTOR,
    properties: ['filter'],
    all: true,
    limit: 80,
  },
  {
    key: 'cleardots',
    selector: 'img[src*="cleardot"]',
    properties: ['filter'],
    all: true,
    limit: 40,
  },
  {
    key: 'tabIcons',
    selector:
      'div[role="complementary"] [role="tab"]:not(:is([aria-label*="add-on" i]:lang(en))) [style*="background-image"]',
    properties: ['filter'],
    all: true,
    limit: 20,
  },
  {
    key: 'addonTabIcons',
    selector:
      'div[role="complementary"] [role="tab"]:is([aria-label*="add-on" i]:lang(en)) [style*="background-image"]',
    properties: ['filter'],
    all: true,
    limit: 20,
  },
  {
    key: 'companionTabs',
    selector: 'div[role="complementary"] [role="tab"]',
    properties: ['display'],
    all: true,
    limit: 20,
  },
  {
    key: 'navText',
    selector: 'div[role="navigation"] *',
    properties: ['color'],
    all: true,
    limit: 30,
  },
  {
    key: 'headerText',
    selector: 'header[role="banner"] *',
    properties: ['color'],
    all: true,
    limit: 30,
  },
  {
    key: 'headerSvgs',
    selector: 'header[role="banner"] svg',
    properties: ['filter'],
    all: true,
    limit: 30,
  },
  {
    key: 'navSvgs',
    selector: 'div[role="navigation"] svg',
    properties: ['filter'],
    all: true,
    limit: 20,
  },
  {
    key: 'geminiWrap',
    selector: 'header[role="banner"] div:has(> * > :is([aria-label="ask gemini" i]:lang(en)))',
    properties: ['filter'],
    all: true,
    limit: 5,
  },
  {
    key: 'gemini',
    selector: 'header[role="banner"] :is([aria-label="ask gemini" i]:lang(en))',
    properties: ['filter'],
    all: true,
    limit: 5,
  },
  {
    key: 'geminiSvg',
    selector: 'header[role="banner"] :is([aria-label="ask gemini" i]:lang(en)) svg',
    properties: ['filter'],
    all: true,
    limit: 5,
  },
  {
    key: 'lockupImg',
    selector: 'img[src*="logo_gmail_lockup"]',
    properties: ['clip-path', 'filter'],
  },
  { key: 'lockupAnchor', selector: LOCKUP_ANCHOR, properties: ['position'], rect: true },
  {
    key: 'lockupOverlay',
    selector: LOCKUP_ANCHOR,
    pseudo: '::after',
    properties: ['content', 'position', 'clip-path', 'filter', 'background-image'],
  },
  { key: 'rail', selector: 'div[role="complementary"]', rect: true },
];

const LIGHT_PROBES = [
  { key: 'root', selector: ':root', properties: ['color-scheme'] },
  { key: 'html', selector: 'html', properties: ['filter'] },
  { key: 'imgs', selector: 'img', properties: ['filter'], all: true, limit: 60 },
  {
    key: 'headerSvgs',
    selector: 'header[role="banner"] svg',
    properties: ['filter'],
    all: true,
    limit: 30,
  },
  {
    key: 'tabIcons',
    selector: 'div[role="complementary"] [role="tab"] [style*="background-image"]',
    properties: ['filter'],
    all: true,
    limit: 20,
  },
  {
    key: 'lockupImg',
    selector: 'img[src*="logo_gmail_lockup"]',
    properties: ['clip-path', 'filter'],
  },
  { key: 'lockupOverlay', selector: LOCKUP_ANCHOR, pseudo: '::after', properties: ['content'] },
  {
    key: 'navText',
    selector: 'div[role="navigation"] *',
    properties: ['color'],
    parentProperties: ['color'],
    all: true,
    limit: 30,
  },
  {
    key: 'headerText',
    selector: 'header[role="banner"] *',
    properties: ['color'],
    parentProperties: ['color'],
    all: true,
    limit: 30,
  },
  { key: 'companion', selector: 'div[role="complementary"]', properties: ['display'] },
  {
    key: 'companionWrappers',
    selector: 'div:has(> [role="complementary"]):not(:has(iframe))',
    properties: ['display'],
    all: true,
    limit: 10,
  },
  {
    key: 'panelToggles',
    selector: SIDE_PANEL_TOGGLE,
    properties: ['display'],
    all: true,
    limit: 5,
  },
  {
    key: 'companionWithFrame',
    selector: 'div[role="complementary"]:has(iframe)',
    properties: ['display'],
    all: true,
    limit: 5,
  },
  { key: 'main', selector: 'div[role="main"]', properties: ['display'] },
];

const SUBFRAME_PROBES = [
  {
    key: 'backgrounds',
    selector: '[style*="background-image"], [style*="background:"], a span[style*="background"]',
    properties: ['filter'],
    all: true,
    limit: 60,
  },
  {
    key: 'imgs',
    selector: 'img',
    properties: ['filter'],
    all: true,
    limit: 40,
    matches: 'img[src*="cleardot"]',
  },
  {
    key: 'monochromeSvgs',
    selector: SUBFRAME_MONOCHROME_SVG_SELECTOR,
    properties: ['filter'],
    all: true,
    limit: 80,
  },
];

// ---------------------------------------------------------------------------
// Loading the production sheet
// ---------------------------------------------------------------------------

/**
 * Where Magimail's stylesheet builder sits under `apps/magimail/dist`, relative to the app.
 */
export const MAGIMAIL_CSS_DIST = 'lib/css.js';

/** Loads Magimail's production stylesheet builders out of its build. */
export function loadMagimailCss() {
  try {
    return withElectronStubbed(() =>
      require(
        fileURLToPath(new URL(`../../../apps/magimail/dist/${MAGIMAIL_CSS_DIST}`, import.meta.url)),
      ),
    );
  } catch (err) {
    throw new Error(
      [
        `✗ Cannot load the Gmail stylesheet from apps/magimail/dist/${MAGIMAIL_CSS_DIST}`,
        '  Build the app first: pnpm --filter magimail run build',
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

function allMatch(measured, key, predicate) {
  return entries(measured, key).every(predicate);
}

function judgePageState(measured) {
  const missing = [];
  for (const [key, selector] of [
    ['banner', 'header[role="banner"]'],
    ['navigation', 'div[role="navigation"]'],
    ['main', 'div[role="main"]'],
  ]) {
    if (!measured[key]?.count || first(measured, key)?.display === 'none') missing.push(selector);
  }
  if (missing.length > 0) {
    return {
      ok: false,
      detail: `the mail page has no ${missing.join(' or ')}; it is not a loaded inbox`,
    };
  }
  const rows = entries(measured, 'rows').length;
  return {
    ok: true,
    detail: `the inbox is loaded: header, navigation, main and ${rows} message row(s)`,
  };
}

function judgeTransparency(measured) {
  const required = [
    ['html', 'html'],
    ['body', 'body'],
    ['navigation', 'the navigation sidebar'],
    ['banner', 'the header'],
    ['bannerRows', 'a header row'],
    ['companion', 'the companion strip'],
    ['companionLists', 'the companion tab list'],
    ['companionTabs', 'a companion tab'],
  ];
  const optional = [
    ['loading', '#loading'],
    ['decoration', 'a decoration panel'],
  ];
  const problems = [];
  let observed = 0;

  const check = (key, label) => {
    if (!measured[key]?.count) {
      problems.push(`${label} is not on the page`);
      return;
    }
    for (const style of entries(measured, key)) {
      if (!isTransparent(style['background-color'])) {
        problems.push(`${label} is ${style['background-color']}`);
        return;
      }
      observed += 1;
    }
  };

  for (const [key, label] of required) check(key, label);
  for (const [key, label] of optional) {
    if (measured[key]?.count) check(key, label);
  }

  if (problems.length > 0) {
    return row('Vibrancy containers', 'fail', problems.slice(0, 3).join('; '));
  }
  return row('Vibrancy containers', 'pass', `${observed} container element(s) clear for vibrancy`);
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
  const count = measured.chromeBanners?.count ?? 0;
  if (count === 0) {
    return row('Download banners', 'skip', 'no browser-download alert is on the page');
  }
  if (!allMatch(measured, 'chromeBanners', (style) => style.display === 'none')) {
    return row('Download banners', 'fail', 'a browser-download alert is visible with the sheet in');
  }
  return row('Download banners', 'pass', `${count} browser-download alert(s) are hidden`);
}

function judgeLocalPanels(measured) {
  const panels = [
    {
      label: 'dialog(s)',
      count: measured.dialogs?.count ?? 0,
      styles: entries(measured, 'dialogs'),
    },
    {
      label: 'Quick settings dropdown(s)',
      count: measured.quickSettings?.count ?? 0,
      styles: entries(measured, 'quickSettings'),
    },
    {
      label: 'open companion panel(s)',
      count: measured.openCompanion?.count ?? 0,
      styles: entries(measured, 'openCompanion'),
    },
  ];
  const observed = panels.filter((panel) => panel.count > 0);
  if (observed.length === 0) {
    return row(
      'Local panels opaque',
      'skip',
      'no dialog, Quick settings dropdown or open companion panel is on the page',
    );
  }
  const wrong = observed.flatMap((panel) =>
    panel.styles
      .filter((style) => !sameColour(style['background-color'], PANEL_WHITE))
      .map((style) => `${panel.label} is ${style['background-color']}`),
  );
  if (wrong.length > 0) {
    return row('Local panels opaque', 'fail', wrong.slice(0, 3).join('; '));
  }
  return row(
    'Local panels opaque',
    'pass',
    observed.map((panel) => `${panel.count} ${panel.label}`).join(', ') + ' keep #ffffff',
  );
}

function judgeScrollbars(measured) {
  const width = first(measured, 'scrollbar')?.width ?? '';
  if (!width) {
    return row(
      'Scrollbars',
      'skip',
      'the engine reported no computed style for ::-webkit-scrollbar',
    );
  }
  const thumb = first(measured, 'scrollbarThumb');
  const track = first(measured, 'scrollbarTrack');
  const problems = [];
  if (width !== SCROLLBAR_WIDTH) problems.push(`the scrollbar is ${width} wide`);
  if (track && !isTransparent(track['background-color'])) {
    problems.push(`the track is ${track['background-color']}`);
  }
  if (thumb && !sameColour(thumb['background-color'], SCROLLBAR_THUMB)) {
    problems.push(`the thumb is ${thumb['background-color']}`);
  }
  if (problems.length > 0) return row('Scrollbars', 'fail', problems.join('; '));
  return row(
    'Scrollbars',
    'pass',
    `an ${SCROLLBAR_WIDTH} scrollbar with a transparent track and a grey thumb`,
  );
}

function judgeCategoryFold() {
  return row(
    'Category fold',
    'skip',
    'the preload marks the category rows and the toggle; the attached browser runs no Magimail preload',
  );
}

function judgeDarkInversion(measured) {
  const problems = [];
  const html = first(measured, 'html');
  const root = first(measured, 'root');
  const body = first(measured, 'body');
  if (!filterMatches(html?.filter, DARK_PAGE_FILTER)) {
    problems.push(`html filter is "${html?.filter ?? ''}"`);
  }
  if (root?.['color-scheme'] !== 'dark') {
    problems.push(`:root color-scheme is "${root?.['color-scheme'] ?? ''}"`);
  }
  if (body?.filter !== 'none') {
    problems.push(`body filter is "${body?.filter ?? ''}"`);
  }
  if (problems.length > 0) return row('Dark inversion', 'fail', problems.join('; '));
  return row(
    'Dark inversion',
    'pass',
    'the page is inverted on html with color-scheme dark and body unfiltered',
  );
}

function judgeCounterInvert(measured, restoreFilter) {
  const imgs = entries(measured, 'imgs');
  const videosCanvases = entries(measured, 'videosCanvases');
  if (imgs.length === 0 && videosCanvases.length === 0) {
    return row('Counter-inverted media', 'skip', 'no image, video or canvas is on the page');
  }
  const problems = [];
  for (const style of imgs) {
    if (style.matches) {
      if (style.filter !== 'none') problems.push(`a cleardot sprite has filter "${style.filter}"`);
    } else if (!filterMatches(style.filter, restoreFilter)) {
      problems.push(`an image has filter "${style.filter}"`);
    }
  }
  for (const style of videosCanvases) {
    if (!filterMatches(style.filter, restoreFilter)) {
      problems.push(`a video or canvas has filter "${style.filter}"`);
    }
  }
  if (problems.length > 0) {
    return row('Counter-inverted media', 'fail', [...new Set(problems)].slice(0, 3).join('; '));
  }
  const photolike = imgs.filter((style) => !style.matches).length;
  return row(
    'Counter-inverted media',
    'pass',
    `${photolike} image(s) carry the production restore filter and ${imgs.length - photolike} cleardot sprite(s) skip it`,
  );
}

function judgeMonochromeIcons(measured) {
  const svgs = entries(measured, 'monochromeSvgs');
  const cleardots = entries(measured, 'cleardots');
  if (svgs.length === 0 && cleardots.length === 0) {
    return row('Monochrome icons', 'skip', 'no monochrome icon is on the page');
  }
  const notNone = [...svgs, ...cleardots].filter((style) => style.filter !== 'none');
  if (notNone.length > 0) {
    return row(
      'Monochrome icons',
      'fail',
      `${notNone.length} monochrome icon(s) carry filter "${notNone[0].filter}" instead of none`,
    );
  }
  return row(
    'Monochrome icons',
    'pass',
    `${svgs.length} inline icon(s) and ${cleardots.length} cleardot sprite(s) keep filter none`,
  );
}

function judgeChromeText(measured) {
  const nav = entries(measured, 'navText');
  const header = entries(measured, 'headerText');
  const all = [...nav, ...header];
  if (all.length === 0) {
    return row('Chrome text', 'skip', 'the navigation and header carry no text');
  }
  const wrong = all.filter((style) => !sameColour(style.color, DARK_CHROME_TEXT));
  if (wrong.length > 0) {
    return row(
      'Chrome text',
      'fail',
      `${wrong.length} chrome text element(s) are ${wrong[0].color}`,
    );
  }
  return row(
    'Chrome text',
    'pass',
    `${all.length} sampled sidebar and header element(s) are ${DARK_CHROME_TEXT}`,
  );
}

function judgeCompanionTabIcons(measured, restoreFilter) {
  const tabs = entries(measured, 'companionTabs');
  if (tabs.length === 0) {
    return row('Companion tab icons', 'skip', 'no companion rail is on the page');
  }
  const icons = entries(measured, 'tabIcons');
  if (icons.length === 0) {
    return row(
      'Companion tab icons',
      'fail',
      `the companion rail has ${tabs.length} tab(s) but none paints its icon as a background-image; the icon rule matched nothing`,
    );
  }
  const problems = [];
  const wrongIcons = icons.filter((style) => !filterMatches(style.filter, restoreFilter));
  if (wrongIcons.length > 0) {
    problems.push(
      `${wrongIcons.length} companion tab icon(s) have filter "${wrongIcons[0].filter}"`,
    );
  }
  const addons = entries(measured, 'addonTabIcons');
  const restoredAddon = addons.filter((style) => style.filter !== 'none');
  if (restoredAddon.length > 0) {
    problems.push(`${restoredAddon.length} add-on glyph(s) are counter-inverted`);
  }
  if (problems.length > 0) return row('Companion tab icons', 'fail', problems.join('; '));
  return row(
    'Companion tab icons',
    'pass',
    `${icons.length} companion tab icon(s) are counter-inverted and ${addons.length} add-on glyph(s) are not`,
  );
}

function judgeChromeIcons(measured) {
  const header = entries(measured, 'headerSvgs');
  const nav = entries(measured, 'navSvgs');
  const all = [...header, ...nav];
  if (all.length === 0) {
    return row('Chrome icons', 'skip', 'the header and navigation carry no inline svg');
  }
  const wrong = all.filter((style) => style.filter !== 'none');
  if (wrong.length > 0) {
    return row(
      'Chrome icons',
      'fail',
      `${wrong.length} chrome svg(s) carry filter "${wrong[0].filter}" instead of none`,
    );
  }
  return row('Chrome icons', 'pass', `${all.length} header and navigation svg(s) keep filter none`);
}

function judgeGemini(measured, restoreFilter) {
  const all = [
    ...entries(measured, 'gemini'),
    ...entries(measured, 'geminiWrap'),
    ...entries(measured, 'geminiSvg'),
  ];
  if (all.length === 0) {
    return row('Ask Gemini button', 'skip', 'no Ask Gemini button is in the header');
  }
  const wrong = all.filter((style) => !filterMatches(style.filter, restoreFilter));
  if (wrong.length > 0) {
    return row(
      'Ask Gemini button',
      'fail',
      `${wrong.length} Ask Gemini element(s) have filter "${wrong[0].filter}"`,
    );
  }
  return row(
    'Ask Gemini button',
    'pass',
    `${all.length} Ask Gemini element(s) keep the brand gradient out of the page inversion`,
  );
}

function judgeLockup(measured, restoreFilter) {
  if (!measured.lockupImg?.count) {
    return row(
      'Gmail lockup',
      'fail',
      'no Gmail lockup img is on the page; the lockup rules matched nothing',
    );
  }
  const image = first(measured, 'lockupImg');
  const anchor = first(measured, 'lockupAnchor');
  const overlay = first(measured, 'lockupOverlay');
  const problems = [];
  if (image?.['clip-path'] !== DARK_LOCKUP_CLIP) {
    problems.push(`the lockup image clip-path is "${image?.['clip-path'] ?? ''}"`);
  }
  if (!filterMatches(image?.filter, restoreFilter)) {
    problems.push(`the lockup image filter is "${image?.filter ?? ''}"`);
  }
  if (anchor?.position !== 'relative') {
    problems.push(`the lockup anchor position is "${anchor?.position ?? ''}"`);
  }
  if (overlay?.content !== '""') {
    problems.push(`the wordmark overlay content is "${overlay?.content ?? ''}"`);
  }
  if (overlay?.position !== 'absolute') {
    problems.push(`the wordmark overlay position is "${overlay?.position ?? ''}"`);
  }
  if (overlay?.['clip-path'] !== DARK_OVERLAY_CLIP) {
    problems.push(`the wordmark overlay clip-path is "${overlay?.['clip-path'] ?? ''}"`);
  }
  if (overlay?.filter !== 'none') {
    problems.push(`the wordmark overlay filter is "${overlay?.filter ?? ''}"`);
  }
  if (!(overlay?.['background-image'] ?? '').includes(LOCKUP_OVERLAY_IMAGE)) {
    problems.push('the wordmark overlay paints no lockup image');
  }
  if (problems.length > 0) return row('Gmail lockup', 'fail', problems.join('; '));
  return row(
    'Gmail lockup',
    'pass',
    'the lockup image is clipped and counter-inverted and the wordmark overlay is positioned against its anchor',
  );
}

function judgeLightResets(measured) {
  const problems = [];
  const root = first(measured, 'root');
  const html = first(measured, 'html');
  if (root?.['color-scheme'] !== 'light') {
    problems.push(`:root color-scheme is "${root?.['color-scheme'] ?? ''}"`);
  }
  if (html?.filter !== 'none') problems.push(`html filter is "${html?.filter ?? ''}"`);

  const imgs = entries(measured, 'imgs');
  if (imgs.length === 0) problems.push('no image is on the page');
  const filteredImgs = imgs.filter((style) => style.filter !== 'none');
  if (filteredImgs.length > 0) problems.push(`${filteredImgs.length} image(s) keep a filter`);

  const svgs = entries(measured, 'headerSvgs');
  const filteredSvgs = svgs.filter((style) => style.filter !== 'none');
  if (filteredSvgs.length > 0) problems.push(`${filteredSvgs.length} header svg(s) keep a filter`);

  const icons = entries(measured, 'tabIcons');
  const filteredIcons = icons.filter((style) => style.filter !== 'none');
  if (filteredIcons.length > 0) {
    problems.push(`${filteredIcons.length} companion tab icon(s) keep a filter`);
  }

  const image = first(measured, 'lockupImg');
  if (!measured.lockupImg?.count) {
    problems.push('no Gmail lockup img is on the page');
  } else {
    if (image?.['clip-path'] !== 'none')
      problems.push(`the lockup image clip-path is "${image?.['clip-path']}"`);
    if (image?.filter !== 'none') problems.push(`the lockup image filter is "${image?.filter}"`);
  }
  const overlay = first(measured, 'lockupOverlay');
  if (overlay && overlay.content !== 'none') {
    problems.push(`the wordmark overlay content is "${overlay.content}"`);
  }

  for (const key of ['navText', 'headerText']) {
    const wrong = entries(measured, key).filter(
      (style) => !sameColour(style.color, style['parent-color']),
    );
    if (wrong.length > 0) {
      problems.push(
        `${wrong.length} ${key === 'navText' ? 'sidebar' : 'header'} element(s) do not inherit their colour`,
      );
    }
  }

  if (problems.length > 0) return row('Light resets', 'fail', problems.slice(0, 3).join('; '));
  return row(
    'Light resets',
    'pass',
    'filters, the lockup clip and overlay, and chrome text colours are reset',
  );
}

function judgeAdRows(adRows) {
  const count = adRows?.count ?? 0;
  if (count === 0) {
    return [
      row('Ad rows visible', 'skip', 'the inbox shows no message rows'),
      row('Ad row hidden', 'skip', 'the inbox shows no message rows'),
    ];
  }
  const rows = adRows.rows ?? [];
  const adCount = rows.filter((entry) => entry.ad).length;
  const genuineCount = count - adCount;
  const hiddenGenuine = rows.filter((entry) => !entry.ad && entry.display === 'none');
  const hiddenAds = rows.filter((entry) => entry.ad && entry.display === 'none');

  const visible =
    hiddenGenuine.length > 0
      ? row(
          'Ad rows visible',
          'fail',
          `the ad hiding rule hid ${hiddenGenuine.length} of ${genuineCount} inbox row(s) that carry no ad marker; compare getHideAdsCss with the live rows`,
        )
      : row(
          'Ad rows visible',
          'pass',
          `none of the ${genuineCount} inbox row(s) without an ad marker is hidden`,
        );

  let adRow;
  if (adCount === 0) {
    adRow = row(
      'Ad row hidden',
      'skip',
      'no ad row is on the page; open a tab that carries ads to exercise the ad hiding',
    );
  } else if (hiddenAds.length === adCount) {
    adRow = row(
      'Ad row hidden',
      'pass',
      `hid ${hiddenAds.length} ad row(s) and left ${genuineCount} genuine row(s) visible`,
    );
  } else {
    adRow = row(
      'Ad row hidden',
      'fail',
      `${adCount - hiddenAds.length} of ${adCount} ad row(s) are still visible`,
    );
  }
  return [visible, adRow];
}

function judgeCompanionHidden(measured) {
  const problems = [];
  if (!measured.companion?.count) {
    problems.push('the companion strip is not on the page');
  } else if (first(measured, 'companion')?.display !== 'none') {
    problems.push('the companion strip is visible');
  }
  if (!measured.companionWrappers?.count) {
    problems.push('no wrapper around the companion strip is on the page');
  } else if (!allMatch(measured, 'companionWrappers', (style) => style.display === 'none')) {
    problems.push('a wrapper around the companion strip is visible');
  }
  if (!measured.panelToggles?.count) {
    problems.push('no side-panel toggle is on the page');
  } else if (!allMatch(measured, 'panelToggles', (style) => style.display === 'none')) {
    problems.push('the side-panel toggle is visible');
  }
  if (first(measured, 'main')?.display === 'none') problems.push('the main region is hidden');

  const withFrame = entries(measured, 'companionWithFrame');
  const hiddenFrame = withFrame.filter((style) => style.display === 'none');
  if (hiddenFrame.length > 0) problems.push('a loaded companion panel holding an iframe is hidden');

  if (problems.length > 0) return row('Companion sidebar hidden', 'fail', problems.join('; '));
  return row(
    'Companion sidebar hidden',
    'pass',
    `hid the companion strip, ${measured.companionWrappers.count} wrapper(s) and the side-panel toggle; the main region stays visible`,
  );
}

function judgeSubframeDark(measured, restoreFilter) {
  const backgrounds = entries(measured, 'backgrounds');
  const imgs = entries(measured, 'imgs');
  const svgs = entries(measured, 'monochromeSvgs');
  if (backgrounds.length === 0 && imgs.length === 0 && svgs.length === 0) {
    return row(
      'Subframe inversion',
      'skip',
      'the subframe carries nothing the subframe sheet styles',
    );
  }
  const problems = [];
  const wrongBackgrounds = backgrounds.filter(
    (style) => !filterMatches(style.filter, restoreFilter),
  );
  if (wrongBackgrounds.length > 0) {
    problems.push(
      `${wrongBackgrounds.length} background image(s) have filter "${wrongBackgrounds[0].filter}"`,
    );
  }
  for (const style of imgs) {
    if (style.matches) {
      if (style.filter !== 'none') problems.push(`a cleardot sprite has filter "${style.filter}"`);
    } else if (!filterMatches(style.filter, restoreFilter)) {
      problems.push(`an image has filter "${style.filter}"`);
    }
  }
  const wrongSvgs = svgs.filter((style) => style.filter !== 'none');
  if (wrongSvgs.length > 0) {
    problems.push(`${wrongSvgs.length} monochrome svg(s) have filter "${wrongSvgs[0].filter}"`);
  }
  if (problems.length > 0) {
    return row('Subframe inversion', 'fail', [...new Set(problems)].slice(0, 3).join('; '));
  }
  return row(
    'Subframe inversion',
    'pass',
    `${backgrounds.length} background image(s) and ${imgs.length} image(s) are counter-inverted and ${svgs.length} monochrome svg(s) are not`,
  );
}

function judgeSubframeLight(measured) {
  const all = [
    ...entries(measured, 'backgrounds'),
    ...entries(measured, 'imgs'),
    ...entries(measured, 'monochromeSvgs'),
  ];
  if (all.length === 0) {
    return row(
      'Subframe light resets',
      'skip',
      'the subframe carries nothing the subframe sheet resets',
    );
  }
  const filtered = all.filter((style) => style.filter !== 'none');
  if (filtered.length > 0) {
    return row(
      'Subframe light resets',
      'fail',
      `${filtered.length} subframe element(s) keep filter "${filtered[0].filter}"`,
    );
  }
  return row('Subframe light resets', 'pass', `${all.length} subframe element(s) keep filter none`);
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

async function measureSubframe(session, css, probes, logError) {
  const context = await findSubframeContext(session);
  if (context.transportError) return { transportError: context.transportError };
  if (context.contextId === null) return { measured: null };

  const applied = await evaluate(session, buildApplyExpression(css), {
    contextId: context.contextId,
    logError,
  });
  if (applied.transportError) return { transportError: applied.transportError };
  try {
    const measured = await readStyles(session, probes, { contextId: context.contextId, logError });
    if (measured.transportError) return { transportError: measured.transportError };
    return { measured: measured.value };
  } finally {
    await clearSheet(session, { contextId: context.contextId }).catch(noop);
  }
}

/**
 * Runs every pass and returns the rows and crops it could observe.
 *
 * The passes are: the light base sheet, the dark sheet, then the light sheet with the ad and
 * companion-sidebar hiding on. The page is left with no probe sheet, its own viewport metrics and
 * no emulated media.
 */
async function runPasses({ session, css, logError = noop }) {
  const checks = [];
  const crops = [];
  const restoreFilter = css.RESTORE_FILTER;

  try {
    let step = await bringToFront(session);
    if (step.transportError) return { transportError: step.transportError };
    const viewport = await setViewport(session);
    if (viewport.transportError) return { transportError: viewport.transportError };

    // --- Light base sheet -------------------------------------------------
    step = await emulateColourScheme(session, 'light');
    if (step.transportError) return { transportError: step.transportError };
    step = await applySheet(session, css.composeGmailCss(), { logError });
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
    checks.push(judgeTransparency(base));
    checks.push(judgeLauncher(base));
    checks.push(judgeDownloadBanners(base));
    checks.push(judgeLocalPanels(base));
    checks.push(judgeScrollbars(base));
    checks.push(judgeCategoryFold());

    const lightCrop = await captureRegion(
      session,
      base,
      'lockupAnchor',
      'magimail-lockup-light',
      'the Gmail lockup in the header under the light sheet',
    );
    if (lightCrop.transportError) return { transportError: lightCrop.transportError };
    crops.push(lightCrop);

    // --- Dark sheet -------------------------------------------------------
    step = await emulateColourScheme(session, 'dark');
    if (step.transportError) return { transportError: step.transportError };
    step = await applySheet(session, css.composeGmailCss({ darkMode: true }), { logError });
    if (step.transportError) return { transportError: step.transportError };

    measured = await readStyles(session, DARK_PROBES, { logError });
    if (measured.transportError) return { transportError: measured.transportError };
    const dark = measured.value;

    checks.push(judgeDarkInversion(dark));
    checks.push(judgeCounterInvert(dark, restoreFilter));
    checks.push(judgeMonochromeIcons(dark));
    checks.push(judgeChromeText(dark));
    checks.push(judgeCompanionTabIcons(dark, restoreFilter));
    checks.push(judgeChromeIcons(dark));
    checks.push(judgeGemini(dark, restoreFilter));
    checks.push(judgeLockup(dark, restoreFilter));

    const lockupDark = await captureRegion(
      session,
      dark,
      'lockupAnchor',
      'magimail-lockup-dark',
      'the Gmail lockup in the header under the dark sheet',
    );
    if (lockupDark.transportError) return { transportError: lockupDark.transportError };
    crops.push(lockupDark);

    const railDark = await captureRegion(
      session,
      dark,
      'rail',
      'magimail-rail-dark',
      'the companion icon strip under the dark sheet',
    );
    if (railDark.transportError) return { transportError: railDark.transportError };
    crops.push(railDark);

    const subframeDark = await measureSubframe(
      session,
      css.getSubframeDarkModeCss(),
      SUBFRAME_PROBES,
      logError,
    );
    if (subframeDark.transportError) return { transportError: subframeDark.transportError };
    checks.push(
      subframeDark.measured
        ? judgeSubframeDark(subframeDark.measured, restoreFilter)
        : row(
            'Subframe inversion',
            'skip',
            'no companion subframe is loaded on the page; the drawer that loads one needs a click this check does not make',
          ),
    );

    // --- Light sheet with the ad and sidebar hiding ------------------------
    step = await emulateColourScheme(session, 'light');
    if (step.transportError) return { transportError: step.transportError };
    step = await applySheet(
      session,
      css.composeGmailCss({ darkMode: false, hideAds: true, hideSidebar: true }),
      { logError },
    );
    if (step.transportError) return { transportError: step.transportError };

    measured = await readStyles(session, LIGHT_PROBES, { logError });
    if (measured.transportError) return { transportError: measured.transportError };
    const light = measured.value;

    const adRows = await readAdRows(session, { logError });
    if (adRows.transportError) return { transportError: adRows.transportError };

    checks.push(judgeLightResets(light));
    checks.push(...judgeAdRows(adRows.value));
    checks.push(judgeCompanionHidden(light));

    const subframeLight = await measureSubframe(
      session,
      css.getSubframeLightModeCss(),
      SUBFRAME_PROBES,
      logError,
    );
    if (subframeLight.transportError) return { transportError: subframeLight.transportError };
    checks.push(
      subframeLight.measured
        ? judgeSubframeLight(subframeLight.measured)
        : row(
            'Subframe light resets',
            'skip',
            'no companion subframe is loaded on the page; the drawer that loads one needs a click this check does not make',
          ),
    );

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
 * Runs the Magimail stylesheet check.
 *
 * Returns `{ exitCode, checks, reason }` for the driver: 0 when every row passed or skipped, 1
 * when a row failed (drift), and 2 when the page was not judged: no loaded inbox, no CDP page, or
 * a baseline that has never been recorded. A missing baseline sets `baseline-missing` only when
 * nothing failed, so a real failure still outranks it.
 */
export async function runMagimailCssCheck({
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
 * Records the checked crops as the baselines, refusing to replace one that already exists unless
 * `adopt` is set. Nothing is recorded against a page that is not a loaded inbox, and the images are
 * never printed; only their paths and sizes are.
 */
export async function recordMagimailCssBaselines({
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
