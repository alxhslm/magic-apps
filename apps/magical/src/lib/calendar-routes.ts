/**
 * Which of Calendar's two full-page modes an account's view is in.
 *
 * Calendar and Tasks are different documents in Google's single-page app: the grid's
 * actions are absent in Tasks and vice versa, so anything that drives a control has to
 * know which one is on screen before it looks for it.
 */
export type ViewMode = 'calendar' | 'tasks';

/**
 * The `/calendar/u/<n>/r` a path is rooted at.
 *
 * One account per partition means `<n>` is almost always `0`, but it is read rather than
 * assumed: signing a second Google account into the same partition moves the view to
 * `u/1`, and a route rebuilt at `u/0` would then land on somebody else's calendar.
 */
export function calendarRoot(currentPath: string | null): string {
  return /^\/calendar\/u\/\d+\/r\b/.exec(currentPath ?? '')?.[0] ?? '/calendar/u/0/r';
}

/**
 * The path part of a view's URL.
 *
 * Compared whole rather than with `includes`, because Calendar's day paths nest as
 * prefixes: `/r/day/2026/9/1` is a substring of `/r/day/2026/9/19`, so a containment
 * test reports arrival at the first day while the view is still showing the nineteenth.
 */
export function pathnameOf(url: string): string | null {
  try {
    return new URL(url).pathname;
  } catch {
    return null;
  }
}

/** The timeframes whose grid draws event chips, so a date path in one can reveal an event. */
const CHIP_TIMEFRAMES = new Set(['day', 'week', 'month', 'customday', 'customweek']);

export function isChipTimeframe(timeframe: string | undefined): timeframe is string {
  return Boolean(timeframe && CHIP_TIMEFRAMES.has(timeframe));
}

/**
 * The route path for `at`, keeping `currentPath`'s account prefix (`/calendar/u/<n>/r`)
 * and view mode when it names a chip-bearing grid, or falling back to `fallbackMode` / `'day'`.
 *
 * Year, Agenda and Schedule draw no chips, so a link to an event on one of those views
 * lands on the day grid instead of a view that cannot show it.
 */
export function calendarDatePath(
  currentPath: string | null,
  at: Date,
  fallbackMode?: string,
): string {
  const mode =
    /\/r\/(day|week|month|year|customday|customweek|agenda|schedule)\b/.exec(
      currentPath ?? '',
    )?.[1] ??
    fallbackMode ??
    'day';
  const resolvedMode = isChipTimeframe(mode) ? mode : 'day';
  return `${calendarRoot(currentPath)}/${resolvedMode}/${at.getFullYear()}/${at.getMonth() + 1}/${at.getDate()}`;
}

/**
 * The mode a path names, from the path alone.
 *
 * Full-screen Tasks is `/calendar/u/<n>/r/tasks`. Bounded on the trailing `/` so a view
 * Google might one day call `/r/tasksomething` is read as a Calendar route rather than
 * mistaken for Tasks and driven as though it had a task list.
 */
export function viewModeForPath(path: string | null): ViewMode {
  return /\/r\/tasks(?:\/|$)/.test(path ?? '') ? 'tasks' : 'calendar';
}

/**
 * The event a full-screen editor's route names, or undefined on any other route.
 *
 * The pop-out editor is a window of its own, not a route in this view.
 */
export function eventIdFromRoute(url: string | null): string | undefined {
  const match = /\/r\/eventedit\/([^/?#]+)/.exec(url ?? '');
  if (!match) return undefined;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return undefined;
  }
}

/**
 * The timeframe Calendar is rendering in its main grid.
 */
export type CalendarTimeframe =
  'day' | 'week' | 'month' | 'year' | 'customday' | 'customweek' | 'agenda' | 'schedule';

/**
 * The view a `magical://date` link may ask for.
 *
 * The subset of timeframes a link carries. A custom view has no route of its own to link to.
 */
export type CalendarView = Extract<CalendarTimeframe, 'day' | 'week' | 'month' | 'year' | 'agenda'>;

const CALENDAR_VIEWS: ReadonlySet<string> = new Set<CalendarView>([
  'day',
  'week',
  'month',
  'year',
  'agenda',
]);

/** The view a link named, or undefined when it named none this build offers. */
export function calendarViewFromLink(raw: string | null): CalendarView | undefined {
  return raw && CALENDAR_VIEWS.has(raw) ? (raw as CalendarView) : undefined;
}

const CALENDAR_TIMEFRAMES: ReadonlySet<string> = new Set<string>([
  'day',
  'week',
  'month',
  'year',
  'customday',
  'customweek',
  'agenda',
  'schedule',
]);

/**
 * The route path for a timeframe and anchor date, under `currentPath`'s account prefix.
 *
 * Unlike `calendarDatePath`, this keeps the timeframe even when it draws no event chips,
 * because the date lock moves accounts to the same view as the active one rather than to a
 * view that can reveal an event. Year and agenda take no day in Google's routes.
 */
export function calendarPathForDate(
  currentPath: string | null,
  timeframe: string,
  dateStr: string,
): string | null {
  if (!CALENDAR_TIMEFRAMES.has(timeframe)) return null;
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(dateStr);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;

  const root = calendarRoot(currentPath);
  if (timeframe === 'year') return `${root}/year/${year}`;
  if (timeframe === 'agenda') return `${root}/agenda/${year}/${month}`;
  return `${root}/${timeframe}/${year}/${month}/${day}`;
}

export interface CalendarRouteInfo {
  timeframe: CalendarTimeframe;
  dateStr?: string; // YYYY-MM-DD
}

/**
 * Extracts timeframe and anchor date from a Calendar route URL or path.
 */
export function parseCalendarRoute(urlOrPath: string | null): CalendarRouteInfo | null {
  if (!urlOrPath) return null;
  const match =
    /\/r\/(day|week|month|year|customday|customweek|agenda|schedule)(?:\/(\d{4})\/(\d{1,2})\/(\d{1,2}))?/.exec(
      urlOrPath,
    );
  if (!match) {
    return null;
  }
  const timeframe = match[1] as CalendarTimeframe;
  let dateStr: string | undefined;
  if (match[2] && match[3] && match[4]) {
    const y = match[2];
    const m = match[3].padStart(2, '0');
    const d = match[4].padStart(2, '0');
    dateStr = `${y}-${m}-${d}`;
  }
  return { timeframe, dateStr };
}
