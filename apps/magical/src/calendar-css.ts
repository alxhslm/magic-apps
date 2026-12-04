import { labelSelectors } from '@magic-apps/core';
import { domAction, domSelector } from './dom-labels.js';

/**
 * CSS injected into the Google Calendar view at `did-navigate`, before first
 * paint. Selectors are ARIA-only: Google Calendar's class names are minified and
 * rotate without notice, and a stale one here fails silently as a flash of
 * unstyled Google chrome.
 *
 * Where a control has no strong hook the clause is built from the locale action map
 * through `labelSelectors`, so it carries a `:lang()` scope and matches only a page
 * in the language the label is written for. A non-English account is left as Google
 * renders it rather than styled as though it were English.
 *
 * Dark mode is deliberately absent. Google Calendar honours
 * `prefers-color-scheme` when its own Appearance setting is left on "Device",
 * and Electron drives that from `nativeTheme.themeSource` — so syncing the theme
 * is a main-process concern, not an injected one. Filtering the page the way
 * Magimail has to filter Gmail would fight Google's own dark palette.
 */

/**
 * The `:lang()`-scoped attribute fragments for a label action, joined for an
 * `:is()` list. The settings panel's aria-label is the only handle Google leaves on
 * it, so its clause is a label union rather than a selector.
 */
function labelUnion(actionKey: string): string {
  return labelSelectors(domAction(actionKey)).join(', ');
}

export interface CalendarCssOptions {
  /** Let macOS vibrancy show through the page. */
  transparent?: boolean;
  /** Hide Google's companion rail — Keep, Tasks, Contacts. */
  hideSidebar?: boolean;
  /** Hide the top-right Calendar/Tasks switcher. */
  hideTasksTab?: boolean;
  /** Whether the app is in dark appearance. */
  dark?: boolean;
}

const BASE_CSS = `
/* Magical — clean desktop canvas */

/* Google's "get the app" and browser-upgrade interruptions */
div[role="alert"]:has(a[href*="google.com/chrome"]),
div[role="dialog"]:has(a[href*="play.google.com"]) {
  display: none !important;
}

/* Native macOS scrollbars */
::-webkit-scrollbar { width: 8px; height: 8px; }
::-webkit-scrollbar-track { background: transparent; }
::-webkit-scrollbar-thumb { background: rgba(128,128,128,0.3); border-radius: 4px; }
::-webkit-scrollbar-thumb:hover { background: rgba(128,128,128,0.55); }

/* Redundant Google apps 3x3 launcher */
#gbwa {
  display: none !important;
}

/*
 * A companion panel is a separate document, so its first paint happens before
 * the injected sheet can reach it. Keep the frame hidden until the injection
 * marks it ready, so the first expansion shows the panel's dark surface rather
 * than a flash of the app's own light one.
 */
iframe[src*="keep.google.com"],
iframe[src*="contacts.google.com"],
iframe[src*="tasks.google.com"],
iframe[src*="www.google.com/maps"],
iframe[src*="maps.google.com"],
iframe[src*="addons.gsuite.google.com"] {
  visibility: hidden !important;
}
iframe[data-magical-subframe-ready] {
  visibility: visible !important;
}

/* Responsive Google Calendar banner: keep branding intact while preventing button overlap */
header[role="banner"] > div,
div[role="banner"] > div {
  min-width: 0 !important;
  max-width: 100% !important;
}
/* Branding cluster: stay fixed-width so Today and < > remain left-aligned */
header[role="banner"] > div > div:first-child {
  flex-grow: 0 !important;
}
/* Middle container: allow flexing while preserving tool clusters */
header[role="banner"] > div > div:nth-child(2) {
  min-width: 0 !important;
  flex: 1 1 auto !important;
  display: flex !important;
}
/* Allow the nav cluster (Today, < >, and date heading) to shrink */
header[role="banner"] > div > div:nth-child(2) > div:first-child {
  min-width: 0 !important;
  flex: 0 1 auto !important;
  display: flex !important;
  overflow: hidden !important;
}
/* Allow wrapper containers inside the nav cluster to shrink, except the Today / < / > group */
header[role="banner"] > div > div:nth-child(2) > div:first-child div:not(:has(> div > span[data-is-tooltip-wrapper] button)) {
  min-width: 0 !important;
}
header[role="banner"] > div > div:nth-child(2) > div:first-child div:has(> div > span[data-is-tooltip-wrapper] button) {
  flex-shrink: 0 !important;
}
/* Date heading: allow shrinking and text truncation when space is tight
 * (plain div sibling of the Today / < / > group on current Calendar; button[aria-haspopup="menu"] on older builds) */
header[role="banner"] > div > div:nth-child(2) > div:first-child div:has(> div > span[data-is-tooltip-wrapper] button) + div,
header[role="banner"] > div > div:nth-child(2) > div:first-child button[aria-haspopup="menu"] {
  min-width: 0 !important;
  flex: 0 1 auto !important;
  overflow: hidden !important;
}
header[role="banner"] > div > div:nth-child(2) > div:first-child div:has(> div > span[data-is-tooltip-wrapper] button) + div div,
header[role="banner"] > div > div:nth-child(2) > div:first-child button[aria-haspopup="menu"] div,
header[role="banner"] > div > div:nth-child(2) > div:first-child button[aria-haspopup="menu"] span {
  min-width: 0 !important;
  max-width: 100% !important;
  overflow: hidden !important;
  text-overflow: ellipsis !important;
  white-space: nowrap !important;
}
/* Prevent tools cluster (Week dropdown) from collapsing */
header[role="banner"] > div > div:nth-child(2) > div:last-child {
  flex-shrink: 0 !important;
}
/* Avatar container: maintain comfortable margin from the window edge */
header[role="banner"] > div > div:last-child {
  flex-shrink: 0 !important;
  padding-right: 16px !important;
}
/* Search container: allow collapsing on narrow viewports */
header[role="banner"] [role="search"],
form[role="search"] {
  min-width: 0 !important;
  flex-shrink: 1 !important;
}
`;

/**
 * The side-panel container and its loading placeholder keep a white surface
 * while a companion iframe is still painting. Paint the panel and its divs dark
 * until the frame is marked ready, then let Google's own surfaces return. Dark
 * mode only: light appearance wants that surface white.
 */
const DARK_SIDE_PANEL_CSS = `
[data-keeps-details-open]:has(iframe:not([data-magical-subframe-ready])) {
  background-color: #131314 !important;
}
[data-keeps-details-open]:has(iframe:not([data-magical-subframe-ready])) div {
  background-color: #131314 !important;
}
`;

/**
 * Only containers are cleared, never their descendants: Google Calendar paints
 * event chips, the current-time marker and the mini-month selection with
 * background colours, and a blanket rule erases all three.
 *
 * `html, body` is not enough on its own. Measuring the live page found exactly
 * two elements painting opaque over the whole window: the app shell, and the
 * week grid at `[role="grid"]`.
 *
 * The shell is cleared and the grid deliberately is not. Vibrancy then shows
 * through the drawer, the header strip and the margins, while the grid — the
 * one dense, read-all-day surface — keeps a solid background behind its events.
 *
 * The shell is the child of `body` holding the main region. Naming it that
 * precisely keeps the rule off Google's toast, which is another child of `body`
 * and paints its own background: `body > div` alone cleared the toast and left
 * near-white text over the desktop.
 */
const TRANSPARENT_CSS = `
html, body {
  background: transparent !important;
}
body > div:has([role="main"]) {
  background-color: transparent !important;
}
header[role="banner"],
div[role="banner"],
div[role="navigation"] {
  background-color: transparent !important;
}

/* Full-screen Tasks renders in a tab panel, not the week grid, so the shells
   above do not reach it. Google paints the panel, a class-named host around it
   and the iframe wrapper opaque; clearing all three lets vibrancy through. The
   host carries no role or data attribute, hence :has.
 
   The editor is excluded. Its form and guests cards hold the Event details tabs,
   so they are ancestors of a tab panel too, and clearing them left the form
   pasted onto the desktop. */
body:not(:has(${domSelector('eventTitle')})) div[role="tabpanel"],
body:not(:has(${domSelector('eventTitle')})) div:has([role="tabpanel"]),
body:not(:has(${domSelector('eventTitle')})) div[role="tabpanel"] div:has(> iframe) {
  background-color: transparent !important;
}

/* Dialogs, menus and settings stay opaque — vibrancy behind a settings form
   makes its text unreadable against whatever is on the desktop. The settings
   region is matched through the action map, so the clause is scoped to its
   language. */
div[role="dialog"],
div[role="menu"],
div[role="listbox"],
div[role="region"]:is(${labelUnion('settings')}) {
  background-color: Canvas !important;
}
`;

/**
 * Hides Google's companion rail — the Keep / Tasks / Contacts / Maps strip down
 * the right edge — and the button that reopens it.
 *
 * Not `getHideSidebarCss` from core, and not a bare `[role="complementary"]`
 * either. Both were tried against a signed-in calendar and both took too much:
 *
 * - Core's rule adds `div:has(> [role="complementary"])`. In Gmail that is a
 *   thin wrapper; in Google Calendar it is an ancestor of the whole week grid,
 *   so the toggle blanked the calendar down to its header and Create button.
 * - `[role="complementary"]` on its own is not the rail. Google Calendar puts
 *   the same role on left-drawer sections — Booking pages, My calendars, Other
 *   calendars — so hiding it took the calendar lists with it.
 *
 * `data-keeps-details-open` is the hook that actually identifies the rail: on a live
 * signed-in calendar it sits on the rail column, the panel itself and the wrapper
 * around the reopen button, and nowhere else. Matching it replaces the English
 * `aria-label*="side panel"` the rule used to depend on.
 *
 * Scoped with `:not(:has(iframe))` so that when Google loads content (like Maps
 * from an event location click) into the side panel, the loaded card remains visible
 * while the empty companion rail and reopen button stay hidden.
 */
const HIDE_SIDEBAR_CSS = `
${domSelector('sidePanel')}:not(:has(iframe)) {
  display: none !important;
}
`;

/**
 * Hides the whole Calendar/Tasks switcher.
 *
 * Measured against a signed-in calendar: the switcher is a plain `div` holding a
 * `span`-wrapped `button` per app — Calendar and Tasks — and carries no role, no
 * authored id and no `data-*` state. Its one handle is the Tasks button's
 * accessible name, "Switch to Tasks", so the clause comes from the locale map and
 * carries its `:lang()` scope. `:has(> span[data-is-tooltip-wrapper] > button)`
 * reaches the container, so the whole segmented control goes, not just the button.
 *
 * Only the top switcher is hidden: the companion rail is left alone, so the Tasks
 * page still loads when reached from it or a link, and `leaveTasksRouteIfActive`
 * moves a view off the Tasks route when the setting is switched on.
 */
const HIDE_TASKS_TAB_CSS = `
div:has(> span[data-is-tooltip-wrapper] > button:is(${labelUnion('tasksTab')})) {
  display: none !important;
}
`;

/**
 * The event editor's header, in the account's view and in its own window alike.
 *
 * In the editor the row is one group of controls, and Google lays it out `space-between`,
 * which leaves about 270px of dead air between Save and the help icon at a full-width
 * window. Both windows inject this same text, so there is one definition rather than two
 * that drift.
 *
 * The page behind the editor is left alone. Painting it would turn the whole window opaque
 * for as long as the editor is open, and it turns opaque and transparent again on the way
 * in and out of the grid. The window that hosts the editor alone paints its own surface
 * instead, because it has no vibrancy behind it.
 */
const EDITOR_CSS = `
html:has(${domSelector('eventTitle')}) header[role="banner"] > div > div {
  justify-content: flex-start !important;
  gap: 10px !important;
}
`;

/** The editor's own appearance, for the window that hosts it. */
export function getEditorCss(): string {
  return EDITOR_CSS;
}

export function getCalendarCss(options: CalendarCssOptions = {}): string {
  const { transparent = true, hideSidebar = false, hideTasksTab = false, dark = false } = options;

  const parts = [BASE_CSS, EDITOR_CSS];
  if (dark) parts.push(DARK_SIDE_PANEL_CSS);
  if (transparent) parts.push(TRANSPARENT_CSS);
  if (hideSidebar) parts.push(HIDE_SIDEBAR_CSS);
  if (hideTasksTab) parts.push(HIDE_TASKS_TAB_CSS);
  return parts.join('\n');
}

/**
 * Any http(s) document in a child frame can be a companion app. The rail is not
 * limited to the Google apps that exist today: a new Google app and a
 * third-party add-on both arrive the same way, so the URL is not an allowlist.
 * Non-document frames — `about:blank`, `data:`, devtools — are left alone.
 */
export function isCalendarSubframeUrl(url: string): boolean {
  return url.startsWith('https://') || url.startsWith('http://');
}

export interface CalendarSubframeCssOptions {
  /** The child frame's URL, which decides whether it is a companion app at all. */
  url: string;
  /** Let macOS vibrancy show through the subframe page. */
  transparent?: boolean;
  /** Whether the app is in dark appearance. */
  dark?: boolean;
}

/**
 * The Tasks embed needs the colour scheme declared in every route. Without it
 * its canvas renders white in dark mode, and the side panel is the route that
 * is on screen most of the time.
 */
const SUBFRAME_TASKS_SCHEME_CSS = `
html {
  color-scheme: light dark;
}
`;

/**
 * The full-screen Tasks route is the one that shows window vibrancy. Clearing
 * the embed's opaque layers (body, the empty data-task-list-id wrapper and the
 * navigation panel) lets the material through without touching the selected
 * list's highlight or the task card. The side-panel Tasks route keeps its own
 * surface: clearing it there left the panel with no background of its own.
 */
const SUBFRAME_TRANSPARENT_CSS = `
html, body {
  background: transparent !important;
}
div[data-task-list-id=""],
div[role="navigation"] > div > div {
  background-color: transparent !important;
}
`;

/**
 * Counter-invert for media under the companion filter, so photographs, logos
 * and map tiles keep the colours Google authored.
 */
const SUBFRAME_RESTORE_FILTER =
  'saturate(0.909091) contrast(1.176471) brightness(0.833333) hue-rotate(180deg) invert(1)';

/**
 * Dark appearance for a companion frame. Keep, Contacts and Maps are the known
 * examples, but the sheet is not tied to their hosts: a new Google app or a
 * third-party add-on receives the same rules. Tasks is excluded in code because
 * it declares a colour scheme and paints its own dark surface, so inverting it
 * would make it light. The injector also skips any other frame that declares a
 * dark colour scheme.
 *
 * The white background is applied before the invert so a transparent body —
 * Contacts and Maps both use one — becomes opaque black rather than showing the
 * light Calendar panel through a filter that only inverted its text.
 *
 * SVG joins the counter-invert because Google's app logos are SVG. The
 * monochrome rule then hands toolbar and control icons back to the page invert,
 * which is what turns a black glyph light on the dark surface. It is the same
 * split Magimail's subframe sheet uses.
 */
const SUBFRAME_DARK_CSS = `
html {
  background: #fff !important;
  filter: invert(1) hue-rotate(180deg) brightness(1.2) contrast(0.85) saturate(1.1) !important;
}
body {
  background: #fff !important;
}
img, video, canvas, svg,
[style*="background-image"],
[style*="background:"] {
  filter: ${SUBFRAME_RESTORE_FILTER} !important;
}
[role="toolbar"] svg,
[role="button"] svg,
[role="link"] svg,
[aria-label] svg,
[data-tooltip] svg,
button svg,
a svg,
img[src*="cleardot"] {
  filter: none !important;
}
`;

export function getCalendarSubframeCss(options: CalendarSubframeCssOptions): string {
  const { url, transparent = true, dark = false } = options;
  if (!isCalendarSubframeUrl(url)) return '';

  // Tasks has its own palette, so it is never inverted. Its full-screen route is
  // the only one that also wants a transparent canvas.
  if (url.startsWith('https://tasks.google.com/')) {
    const fullscreen = url.includes('/embed/fullscreen/');
    return transparent && fullscreen
      ? `${SUBFRAME_TASKS_SCHEME_CSS}\n${SUBFRAME_TRANSPARENT_CSS}`
      : SUBFRAME_TASKS_SCHEME_CSS;
  }

  return dark ? SUBFRAME_DARK_CSS : '';
}
