/**
 * What a failed deep link does about it: a dialog, or a line in the log.
 *
 * A link that named a thread or an event and could not open it earns a dialog: the user asked for
 * something specific and got nothing. Anything else is logged, because a link that named nothing
 * gives them nothing to act on.
 *
 * See `docs/shared/deep-links.md`.
 */

import { dialog, type BaseWindow } from 'electron';
import type { UiTranslator } from './ui-strings.js';

/**
 * `unusable` names nothing specific: a link that does not parse, a route the build does not
 * serve, a parameter that cannot be acted on, an id that is not one the app could have issued.
 * `namedTargetFailed` named a thread or an event the app knows how to open, and could not.
 */
export type DeepLinkFailure = 'unusable' | 'namedTargetFailed';

/** What the failure does about it. */
export type DeepLinkFailureReport = 'dialog' | 'log';

/** The tier for a failure. Only a named target that did not open interrupts the user. */
export function deepLinkFailureReport(failure: DeepLinkFailure): DeepLinkFailureReport {
  return failure === 'namedTargetFailed' ? 'dialog' : 'log';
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
