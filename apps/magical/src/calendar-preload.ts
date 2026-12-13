import { contextBridge, ipcRenderer } from 'electron';
import { applyMainWorldIdentity, chromeBrands, chromeFullVersionBrands } from '@magic-apps/core';
import { extractRawCalendarList, extractGaiaId, extractGoogleApiKey } from './calendar-list.js';
import {
  readsDrawnRange,
  resolveAnchorDate,
  visibleDateRange,
  visibleWeekStartWeekday,
} from './calendar-visible-range.js';
import {
  CALENDAR_LIST_CHANNEL,
  GCAL_EDIT_WINDOW_CHANNEL,
  GCAL_EVENT_SELECTION_CHANNEL,
  GCAL_GRID_SCROLL_CHANNEL,
  GCAL_SCROLL_TO_HOUR_CHANNEL,
  GCAL_VIEW_MODE_CHANNEL,
} from './constants.js';
import { domAction } from './dom-labels.js';
import { openPanelEventId } from './event-panel.js';

/**
 * Completes the Chrome identity inside the Google Calendar page.
 *
 * `configureGoogleSession` makes the headers and `navigator.userAgent` name
 * branded Chrome, but it cannot reach `navigator.userAgentData`, which Electron
 * leaves reporting bare Chromium. Google scores the disagreement, not any single
 * value — headers claiming Chrome over a navigator that says Chromium is what
 * produces "This browser or app may not be secure" at sign-in.
 *
 * Magical does not load `@magic-apps/core/preload`: that one also installs Gmail's
 * mailbox-change observer, the `magimailBridge` API and the Gmail print-view
 * suppression, none of which mean anything here. Only the identity is shared,
 * from the same brand lists `session.ts` puts on the headers.
 *
 * Must run in the page's **main** world. With `contextIsolation: true` an
 * ordinary preload patch lands in the isolated world, where Google's scripts
 * never see it.
 */
try {
  contextBridge.executeInMainWorld({
    func: applyMainWorldIdentity,
    args: [chromeBrands(), chromeFullVersionBrands()],
  });
} catch {
  // A page that blocks the patch is still better than no page.
}

/**
 * Reports the account's calendars, read from the page Google served.
 *
 * `initialdata` is a script tag in the document itself, so this needs nothing from the
 * page's own code: the isolated world shares the DOM, and reading a tag out of it asks
 * no more of the page than the CSS injection already does.
 *
 * The alternative was to intercept the `sync.sync` response, which carries the same list.
 * It was built and dropped: that endpoint answers 403 without the opaque sync token the
 * web client builds, so the response has to be caught rather than asked for, and only a
 * *full* sync carries any calendars -- a client holding a usable token asks for a delta,
 * which carries none. Catching it also meant patching Google's own `XMLHttpRequest` from
 * the page's main world and passing the body back across a `window.postMessage` bridge,
 * all of which this replaces.
 */
function reportCalendars(): void {
  const tag = document.getElementById('initialdata');
  if (!tag?.textContent) return;

  try {
    const parsed = JSON.parse(tag.textContent);
    const calendars = extractRawCalendarList(parsed);
    const gaiaId = extractGaiaId(parsed);
    // Google's public browser key, read from the page rather than committed to the
    // repository. The main process cannot reach the page's `window`, and the script tag
    // carries the same object as text, so it is read here and relayed like the Gaia ID.
    const apiKey =
      extractGoogleApiKey(document.querySelector('script[data-id="_gd"]')?.textContent) ??
      extractGoogleApiKey(tag.textContent);
    if (calendars.length > 0 || gaiaId || apiKey) {
      ipcRenderer.send(CALENDAR_LIST_CHANNEL, {
        calendars,
        gaiaId: gaiaId ?? undefined,
        apiKey: apiKey ?? undefined,
      });
    }
  } catch {
    // A page whose shape this build cannot read leaves the account's calendars as they
    // are, which is better than clearing them.
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', reportCalendars, { once: true });
} else {
  reportCalendars();
}

/**
 * Observes Google Calendar's active timeframe and anchor date, relaying changes
 * to the main process so the native companion sidebar adapts its presentation.
 */
const VIEW_KEY_TO_TIMEFRAME: Record<string, string> = {
  DAY: 'day',
  WEEK: 'week',
  MONTH: 'month',
  CUSTOM_DAYS: 'customday',
  CUSTOM_WEEKS: 'week',
  YEAR: 'year',
  AGENDA: 'schedule',
  SCHEDULE: 'schedule',
};

let lastReportedTimeframe: string | null = null;
let lastReportedDate: string | null = null;
let lastReportedFirstWeekday: number | null = null;
let lastReportedRangeStart: string | null = null;
let lastReportedRangeEnd: string | null = null;

/**
 * Month view turns a vertical wheel into a month change.
 *
 * It is Calendar's own gesture, and it means a trackpad cannot be used to scroll the
 * grid without the month moving under it. Horizontal scroll stays with Calendar, which
 * is how time is moved in its grid; only the vertical, month-changing one is stopped.
 *
 * Registered from the preload so it is earlier than Calendar's own listener: a listener
 * added later loses the race, even with `stopImmediatePropagation`.
 */
function isMonthGridWheel(event: WheelEvent): boolean {
  if (lastReportedTimeframe !== 'month' || event.ctrlKey) return false;
  if (Math.abs(event.deltaY) < Math.abs(event.deltaX)) return false;
  const target = event.target;
  return target instanceof Element && target.closest('[role="main"]') !== null;
}

window.addEventListener(
  'wheel',
  (event) => {
    if (!isMonthGridWheel(event)) return;
    event.stopImmediatePropagation();
  },
  { capture: true, passive: false },
);

/**
 * Every date Calendar has drawn in its main grid, from the packed `data-datekey`
 * attribute. The left-hand mini month is outside `[role="main"]`, so its dates cannot
 * be mistaken for the displayed range.
 */
function visibleDateKeys(): string[] {
  const main = document.querySelector('[role="main"]') ?? document.body;
  if (!main) return [];
  return Array.from(main.querySelectorAll('[data-datekey]'))
    .map((el) => el.getAttribute('data-datekey'))
    .filter((key): key is string => Boolean(key));
}

function todayISO(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

function checkViewMode(): void {
  const path = window.location.pathname;
  const match =
    /\/r\/(day|week|month|year|customday|customweek|agenda|schedule)(?:\/(\d{4})\/(\d{1,2})\/(\d{1,2}))?/.exec(
      path,
    );

  let timeframe: string | null = null;
  let dateStr: string | null = null;

  if (match) {
    timeframe = match[1];
    if (match[2] && match[3] && match[4]) {
      const y = match[2];
      const m = match[3].padStart(2, '0');
      const d = match[4].padStart(2, '0');
      dateStr = `${y}-${m}-${d}`;
    }
  }

  if (!timeframe) {
    const el = document.querySelector('[data-viewkey], [data-view-key], [data-view]');
    const rawKey =
      el?.getAttribute('data-viewkey') ||
      el?.getAttribute('data-view-key') ||
      el?.getAttribute('data-view');
    const key = rawKey?.toUpperCase();
    if (key && VIEW_KEY_TO_TIMEFRAME[key]) {
      timeframe = VIEW_KEY_TO_TIMEFRAME[key];
    }
  }

  if (!timeframe) return;

  // Calendar can stay on a view with no date in the route, so the rendered grid is the
  // authority on what is on screen. Defaulting to today here is what used to move the
  // sidebar to the current month while Calendar showed another one.
  const dateKeys = visibleDateKeys();
  const resolvedDate = resolveAnchorDate({
    timeframe,
    routeDateStr: dateStr,
    dateKeys,
    todayISO: todayISO(),
  });
  dateStr = resolvedDate;

  // The grid the sidebar is aligned to also gives the day Google starts its weeks on. It
  // travels with the view mode because it is a property of what is on screen, and it is
  // included in the dedupe so that changing Start of the week in Google's settings
  // republishes even when the date on screen does not move.
  const firstWeekday = visibleWeekStartWeekday(timeframe, dateKeys);

  // The days actually drawn, which is what the main process has to be able to show. Both
  // ends rather than a span from where the user came from: a jump from this decade to the
  // next asks for the month on screen, not for the four years between them.
  const range = readsDrawnRange(timeframe) ? visibleDateRange(dateKeys) : null;

  // `?? null` on both sides, so a view that reports no range compares equal to the last view that
  // reported none. Comparing `undefined` against `null` would republish on every mutation.
  const rangeStart = range?.start ?? null;
  const rangeEnd = range?.end ?? null;

  if (
    timeframe !== lastReportedTimeframe ||
    dateStr !== lastReportedDate ||
    firstWeekday !== lastReportedFirstWeekday ||
    rangeStart !== lastReportedRangeStart ||
    rangeEnd !== lastReportedRangeEnd
  ) {
    lastReportedTimeframe = timeframe;
    lastReportedDate = dateStr;
    lastReportedFirstWeekday = firstWeekday;
    lastReportedRangeStart = rangeStart;
    lastReportedRangeEnd = rangeEnd;
    ipcRenderer.send(GCAL_VIEW_MODE_CHANNEL, {
      timeframe,
      dateStr,
      firstWeekday,
      ...(range ? { rangeStart: range.start, rangeEnd: range.end } : {}),
    });
  }

  checkGridScrollContainer();
}

/**
 * Observes the main 24-hour time grid scroll container in Day, Week, and 4-Day views,
 * relaying the vertical scroll position and computed hour row height so the companion
 * sidebar's timeline aligns in lockstep.
 */
let activeScrollContainer: HTMLElement | null = null;
let activeResizeObserver: ResizeObserver | null = null;
let lastReportedScrollTop = -1;
let lastReportedHourHeight = -1;
let lastReportedGridTop = -1;
let lastReportedGridHeight = -1;
let lastReportedCardTop = -1;
let scrollRaf: number | null = null;
let isProgrammaticScroll = false;
let programmaticScrollTimeout: ReturnType<typeof setTimeout> | null = null;

ipcRenderer.on(GCAL_SCROLL_TO_HOUR_CHANNEL, (_event, payload: { hour?: number }) => {
  if (typeof payload?.hour !== 'number' || !activeScrollContainer) return;
  const hourHeight = measureHourHeight(activeScrollContainer);
  const targetScrollTop = Math.round(payload.hour * hourHeight);
  if (Math.abs(activeScrollContainer.scrollTop - targetScrollTop) > 2) {
    isProgrammaticScroll = true;
    if (programmaticScrollTimeout) {
      clearTimeout(programmaticScrollTimeout);
    }
    activeScrollContainer.scrollTop = targetScrollTop;
    lastReportedScrollTop = targetScrollTop;
    programmaticScrollTimeout = setTimeout(() => {
      isProgrammaticScroll = false;
      programmaticScrollTimeout = null;
    }, 100);
  }
});

function isTimeGridView(timeframe: string | null): boolean {
  if (!timeframe) return false;
  return ['day', 'week', 'customday', 'custom_days', 'fourday', '4day'].includes(
    timeframe.toLowerCase(),
  );
}

function measureCardTop(): number {
  const main = document.querySelector('[role="main"]');
  if (main) {
    const rect = main.getBoundingClientRect();
    if (rect.top >= 30 && rect.top <= 250) {
      return rect.top;
    }
  }
  return 64;
}

function measureHourHeight(container: HTMLElement): number {
  // Check if there is a column with 24 hour slots
  const candidates = Array.from(container.querySelectorAll<HTMLElement>('div')).filter(
    (d) => d.children.length === 24,
  );
  if (candidates.length > 0) {
    const firstRow = candidates[0].children[0] as HTMLElement;
    const h = firstRow.getBoundingClientRect().height;
    if (h >= 30 && h <= 120) {
      return h;
    }
  }

  // Google Calendar default row height is 48px (or 40px in compact mode)
  if (container.scrollHeight >= 900) {
    return Math.round((container.scrollHeight - 1) / 24);
  }

  return 48;
}

function findGridScrollContainer(): HTMLElement | null {
  const main = document.querySelector('[role="main"]');
  if (!main) return null;

  // 1. In Day, Week, and 4-Day views, Google Calendar renders the scrollable
  // 24-hour time grid strictly inside [role="main"] as '.mDPmMe'.
  const mdp = main.querySelector<HTMLElement>('.mDPmMe');
  if (mdp && mdp.scrollHeight > mdp.clientHeight && mdp.clientHeight > 100) {
    return mdp;
  }

  // 2. Fallback: Search for any scrollable container strictly inside [role="main"]
  // with scrollHeight >= 900 (24 hours is at least 24 * 38 = 912px).
  const candidates = Array.from(main.querySelectorAll<HTMLElement>('div'));
  for (const el of candidates) {
    if (el.scrollHeight >= 900 && el.clientHeight > 150) {
      const style = window.getComputedStyle(el);
      if (style.overflowY === 'auto' || style.overflowY === 'scroll') {
        return el;
      }
    }
  }

  return null;
}

function reportGridScroll(): void {
  if (isProgrammaticScroll) return;
  if (!activeScrollContainer || !isTimeGridView(lastReportedTimeframe)) return;
  const scrollTop = activeScrollContainer.scrollTop;
  const hourHeight = measureHourHeight(activeScrollContainer);
  const rect = activeScrollContainer.getBoundingClientRect();
  const gridTop = rect.top;
  const gridHeight = rect.height;
  const cardTop = measureCardTop();

  if (
    Math.abs(scrollTop - lastReportedScrollTop) < 0.5 &&
    Math.abs(hourHeight - lastReportedHourHeight) < 0.5 &&
    Math.abs(gridTop - lastReportedGridTop) < 0.5 &&
    Math.abs(gridHeight - lastReportedGridHeight) < 0.5 &&
    Math.abs(cardTop - lastReportedCardTop) < 0.5
  ) {
    return;
  }
  lastReportedScrollTop = scrollTop;
  lastReportedHourHeight = hourHeight;
  lastReportedGridTop = gridTop;
  lastReportedGridHeight = gridHeight;
  lastReportedCardTop = cardTop;

  const hour = scrollTop / hourHeight;

  ipcRenderer.send(GCAL_GRID_SCROLL_CHANNEL, {
    hour,
    hourHeight,
    gridTop,
    gridHeight,
    cardTop,
  });
}

function onScrollThrottled(): void {
  if (scrollRaf) return;
  scrollRaf = requestAnimationFrame(() => {
    scrollRaf = null;
    reportGridScroll();
  });
}

function checkGridScrollContainer(): void {
  if (!isTimeGridView(lastReportedTimeframe)) {
    if (activeScrollContainer) {
      activeScrollContainer.removeEventListener('scroll', onScrollThrottled);
      window.removeEventListener('resize', onScrollThrottled);
      if (activeResizeObserver) {
        activeResizeObserver.disconnect();
        activeResizeObserver = null;
      }
      activeScrollContainer = null;
      lastReportedScrollTop = -1;
      lastReportedHourHeight = -1;
      lastReportedGridTop = -1;
      lastReportedGridHeight = -1;
      lastReportedCardTop = -1;
    }
    return;
  }

  const container = findGridScrollContainer();
  if (container && container !== activeScrollContainer) {
    if (activeScrollContainer) {
      activeScrollContainer.removeEventListener('scroll', onScrollThrottled);
    }
    if (activeResizeObserver) {
      activeResizeObserver.disconnect();
      activeResizeObserver = null;
    }
    activeScrollContainer = container;
    activeScrollContainer.addEventListener('scroll', onScrollThrottled, { passive: true });
    window.addEventListener('resize', onScrollThrottled, { passive: true });
    activeResizeObserver = new ResizeObserver(() => {
      onScrollThrottled();
    });
    activeResizeObserver.observe(container);
    const main = document.querySelector('[role="main"]');
    if (main) {
      activeResizeObserver.observe(main);
    }
    reportGridScroll();
  } else if (activeScrollContainer) {
    reportGridScroll();
  }
}

let checkDebounceTimer: ReturnType<typeof setTimeout> | null = null;
function debouncedCheckViewMode(): void {
  if (checkDebounceTimer) clearTimeout(checkDebounceTimer);
  // Only the view mode. A route change says nothing about the panel: Calendar draws the
  // panel for the new route a beat after the route arrives, so checking here raced that
  // paint and reported whichever it happened to see. A panel opening and closing is a DOM
  // mutation, which the observer below reports; the route's own event is read in main.
  checkDebounceTimer = setTimeout(checkViewMode, 80);
}

/**
 * The id of the event whose detail panel is open, or null.
 *
 * The decision is in `event-panel.ts`, because a page script is the one place a suite cannot
 * reach and that is exactly how the event editor came to be reported as a panel.
 */
function panelEventId(): string | null {
  return openPanelEventId(document);
}

let lastReportedSelection: string | null = null;

/**
 * Reports the event on screen so the toolbar's Share item can follow it.
 *
 * Closing the panel sends the null as well: an item left holding the last event would
 * share something the user can no longer see.
 */
function checkEventSelection(): void {
  const eid = panelEventId();
  if (eid === lastReportedSelection) return;
  lastReportedSelection = eid;
  ipcRenderer.send(GCAL_EVENT_SELECTION_CHANNEL, { eid });
}

try {
  contextBridge.executeInMainWorld({
    func: () => {
      try {
        const origPush = history.pushState.bind(history);
        history.pushState = function (...args) {
          const result = origPush(...args);
          window.dispatchEvent(new Event('magical:navigation'));
          return result;
        };
        const origReplace = history.replaceState.bind(history);
        history.replaceState = function (...args) {
          const result = origReplace(...args);
          window.dispatchEvent(new Event('magical:navigation'));
          return result;
        };
      } catch {
        // Guard against restricted window contexts
      }
    },
    args: [],
  });
} catch {
  // Guard against restricted window contexts
}

try {
  const origPushState = history.pushState.bind(history);
  history.pushState = function (...args) {
    const result = origPushState(...args);
    debouncedCheckViewMode();
    return result;
  };

  const origReplaceState = history.replaceState.bind(history);
  history.replaceState = function (...args) {
    const result = origReplaceState(...args);
    debouncedCheckViewMode();
    return result;
  };
} catch {
  // Guard against restricted window contexts
}

window.addEventListener('popstate', debouncedCheckViewMode);
window.addEventListener('hashchange', debouncedCheckViewMode);
window.addEventListener('magical:navigation', debouncedCheckViewMode);

/**
 * A pop-out control in the event panel's icon row.
 *
 * Inserted into the row rather than floated over it, so it takes Google's own spacing,
 * and re-inserted whenever the panel is rebuilt, which happens on every event change.
 * The click is stopped before it reaches the toolbar: their handlers read a press by
 * position, and a button they did not draw would be read as whichever control sits there.
 *
 * The event is named by the panel itself. Its own subtree carries the `data-eventid` that
 * was clicked to open it, so the control needs no lookup of its own and cannot drift from
 * what is on screen.
 */
/**
 * Opens the event editor in a window when the panel's edit control is clicked with Command.
 *
 * The control has no id, so it is found through the label map the rest of the app uses
 * rather than by matching English text here. Every translation the map carries is matched,
 * not the one this machine is set to: the page's language is Google's setting rather than
 * the system's, and the map is the app's record of the languages it has been taught.
 *
 * The click is stopped before Google sees it. Left alone it opens the editor in this
 * document, which is the thing being avoided: an editor here holds the whole view, and
 * every later reveal into it is held until the draft is finished or discarded.
 */
function installEditInWindow(): void {
  const editLabels = new Set(
    Object.values(domAction('editEvent').labels ?? {})
      .flat()
      .map((label) => label.trim()),
  );
  // The create control has no label of its own, so it is matched through the hook the rest
  // of the app already drives it by, and only inside the drawer that scopes it.
  const create = domAction('create');
  const createSelector = create.selectors?.[0] ?? null;
  const createScope = create.scope ?? null;
  if (editLabels.size === 0 && !createSelector) return;

  document.addEventListener(
    'click',
    (event) => {
      if (!event.metaKey || event.defaultPrevented) return;
      const target =
        event.target instanceof Element
          ? event.target.closest('button, [role="button"], [aria-haspopup]')
          : null;
      if (!target) return;

      // Create: a new event in a window, skipping the menu it would open. That menu exists
      // to choose between an event and a task, and the gesture asks for the window.
      if (
        createSelector &&
        target.matches(createSelector) &&
        (!createScope || target.closest(createScope))
      ) {
        event.preventDefault();
        event.stopPropagation();
        ipcRenderer.send(GCAL_EDIT_WINDOW_CHANNEL, {});
        return;
      }

      const label = target.getAttribute('aria-label')?.trim();
      if (!label || !editLabels.has(label)) return;

      const dialog = target.closest('div[role="dialog"]');
      const eid = dialog?.querySelector('[data-eventid]')?.getAttribute('data-eventid');
      if (!eid) return;

      event.preventDefault();
      event.stopPropagation();
      ipcRenderer.send(GCAL_EDIT_WINDOW_CHANNEL, { eid });
    },
    true,
  );
}

function attachViewObservers(): void {
  checkViewMode();
  checkEventSelection();
  installEditInWindow();

  const observer = new MutationObserver(() => {
    debouncedCheckViewMode();
    checkEventSelection();
  });
  if (document.body) {
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: [
        'data-viewkey',
        'data-view-key',
        'data-view',
        'data-datekey',
        'data-eventid',
      ],
    });
  }

  const titleEl = document.querySelector('title');
  if (titleEl) {
    const titleObserver = new MutationObserver(debouncedCheckViewMode);
    titleObserver.observe(titleEl, { childList: true, characterData: true, subtree: true });
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', attachViewObservers, { once: true });
} else {
  attachViewObservers();
}
