import { TOOLBAR_HEIGHT } from '@magic-apps/core';

/** Google Calendar endpoints and the window metrics the layout is built from. */

export const CALENDAR_BASE_URL = 'https://calendar.google.com';
export const CALENDAR_APP_URL = 'https://calendar.google.com/calendar/r';
export const CALENDAR_HELP_URL = 'https://support.google.com/calendar';
export const CALENDAR_LOGIN_URL =
  'https://accounts.google.com/ServiceLogin?service=cl&continue=https://calendar.google.com/calendar/r';

/** Origins that stay inside the app; everything else is handed to the browser. */
export const INTERNAL_ORIGINS = [
  'https://calendar.google.com',
  'https://accounts.google.com',
  'https://myaccount.google.com',
] as const;

export const DEFAULT_PARTITION = 'persist:magical_personal';

/**
 * Vertical inset reserved above the calendar view for the native NSToolbar.
 */
export const TITLEBAR_HEIGHT = TOOLBAR_HEIGHT;

/**
 * How a view tells the main process what calendars its account has.
 *
 * The account is not named on the message: the main process knows which view sent it,
 * and a renderer naming its own account could name somebody else's.
 */
export const CALENDAR_LIST_CHANNEL = 'magical:calendar-list';

/**
 * How a view tells the main process that its timeframe or anchor date changed.
 */
export const GCAL_VIEW_MODE_CHANNEL = 'magical:gcal-view-mode';

/**
 * How a view tells the main process that its 24-hour time grid scroll position changed.
 */
export const GCAL_GRID_SCROLL_CHANNEL = 'magical:gcal-grid-scroll';

/**
 * How a view asks for one event's editor to be opened in a window of its own.
 *
 * Sent when the panel's edit control is clicked with Command held. The account is not
 * named: the main process knows which view sent it, as with every other channel.
 */
export const GCAL_EDIT_WINDOW_CHANNEL = 'magical:gcal-edit-window';

/**
 * How the main process asks a calendar view to scroll its 24-hour time grid to a target hour.
 */
export const GCAL_SCROLL_TO_HOUR_CHANNEL = 'magical:gcal-scroll-to-hour';

/**
 * How a view reports which event is on screen, for the toolbar's Share item.
 *
 * Sent when the event changes and when it goes away, so the item dims rather than
 * sharing whatever was last there. The full-screen editor names its event in the route,
 * which the main process reads itself; this carries the detail panel, which has no route.
 */
export const GCAL_EVENT_SELECTION_CHANNEL = 'magical:gcal-event-selection';
