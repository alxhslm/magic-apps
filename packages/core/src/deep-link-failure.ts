/**
 * What a failed deep link does about it: a dialog, or a line in the log.
 *
 * One rule for both apps, because it was chosen per call site and drifted. It turns on who
 * asked: a dialog only for a link that arrived from outside the app and named a thread or an
 * event it then could not open; a log line for everything else. `docs/shared/deep-links.md`
 * carries the reasoning and the call sites.
 */

import { dialog, type BaseWindow } from 'electron';
import type { UiTranslator } from './ui-strings.js';

/**
 * Who raised the failure.
 *
 * `external` is the `open-url` event, a launch or second-instance argv, a `mailto:`, a
 * `webcal:` from a browser, a double-clicked `.ics`. `internal` is the app itself: a menu bar
 * row, the sidebar, a banner, or a fallback after an action it took.
 */
export type DeepLinkOrigin = 'external' | 'internal';

/**
 * `unusable` names nothing specific: a link that does not parse, a route the build does not
 * serve, a parameter that cannot be acted on. `namedTargetFailed` named a thread or an event
 * the app knows how to open, and could not open it.
 */
export type DeepLinkFailure = 'unusable' | 'namedTargetFailed';

/** What the failure does about it: raise a dialog, or write one line and move on. */
export type DeepLinkFailureReport = 'dialog' | 'log';

export function deepLinkFailureReport(
  origin: DeepLinkOrigin,
  failure: DeepLinkFailure,
): DeepLinkFailureReport {
  return origin === 'external' && failure === 'namedTargetFailed' ? 'dialog' : 'log';
}

/**
 * The catalogue keys one app's dialog needs, so its ui-strings test can assert they exist.
 *
 * `message` names the kind of thing that failed and `detail` says which one, with `{target}`
 * filled from the link. Both apps have their own wording, so both own these strings.
 */
export interface DeepLinkFailureKeys {
  title: string;
  message: string;
  detail: string;
  dismiss: string;
}

/**
 * Shows the dialog for a failure the rule sends to the user.
 *
 * The window is optional because a link often arrives with none, and a modal attached to a
 * destroyed one throws. Passing the window when there is one is what keeps the dialog a sheet
 * on the app rather than a floating box over whatever app the user moved to.
 */
export async function showDeepLinkFailureDialog(
  window: BaseWindow | null | undefined,
  { title, message, detail, dismiss }: DeepLinkFailureKeys,
  target: string,
  t: UiTranslator,
): Promise<void> {
  const options = {
    type: 'warning' as const,
    title: t(title),
    message: t(message),
    detail: t(detail, { target }),
    buttons: [t(dismiss)],
    defaultId: 0,
    noLink: true,
  };
  const parent = window && !window.isDestroyed() ? window : null;
  if (parent) {
    await dialog.showMessageBox(parent, options);
  } else {
    await dialog.showMessageBox(options);
  }
}
