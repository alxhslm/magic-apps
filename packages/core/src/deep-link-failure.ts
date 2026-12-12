/**
 * What a failed deep link does about it: a dialog, or a line in the log.
 *
 * Both apps have the same problem, and it is not that any one failure is wrong; it is
 * that the tier was chosen per call site, so it drifted. This module is the choice made
 * once. It is pure, so the tiers are testable and the next route that fails has an
 * obvious place to say which it is.
 *
 * The rule turns on who asked, because that is what decides whether a dialog is help or
 * noise:
 *
 * - **Outside the app, naming something specific.** The user clicked a link in a phone, a
 *   colleague's mail or a web page, and is waiting on the result. A thread or an event that
 *   would not open gets a dialog, because from where they sit the app came forward and then
 *   did nothing, which is indistinguishable from a bug.
 * - **Outside the app, naming nothing.** A link that does not parse, or names a route this
 *   build does not serve, is logged and dropped, and the app does not come forward. A custom
 *   scheme is a public surface: any page or mail client can launch one, so a dialog here is a
 *   window any buggy or malicious link generator could raise over the user's work. The
 *   failure is also not the clicker's to fix, because the person who made the link is often
 *   not the person clicking it.
 * - **The app asked itself.** A menu bar row, the sidebar, a banner, or the app's own
 *   fallback after an action it took. The user is already looking at the surface that asked,
 *   so a dialog for a stale cached event is noise over the thing they are using.
 *
 * The two apps differ only in what they call the named thing (a thread, an event) and in
 * their wording, which is why the catalogue keys arrive as an argument rather than living
 * here. See `docs/shared/deep-links.md`.
 */

import { dialog, type BaseWindow } from 'electron';
import type { UiTranslator } from './ui-strings.js';

/**
 * Who raised the failure.
 *
 * `external` is a link that arrived from outside the app: the `open-url` event, a launch or
 * second-instance argv, a `mailto:`, a `webcal:` from a browser, a double-clicked `.ics`.
 * `internal` is anything the app raised to itself.
 */
export type DeepLinkOrigin = 'external' | 'internal';

/**
 * How a link failed, which is all the rule needs to know about the route that failed.
 *
 * `unusable` is every failure that names nothing specific: a link that does not parse, a
 * route the build does not serve, a parameter that cannot be acted on. `namedTargetFailed`
 * is a link that named a thread or an event the app knows how to open and could not.
 */
export type DeepLinkFailure = 'unusable' | 'namedTargetFailed';

/** What the failure does about it: raise a dialog, or write one line and move on. */
export type DeepLinkFailureReport = 'dialog' | 'log';

/**
 * The tier for a failure.
 *
 * Only an external link that named something specific earns a dialog; every other pair is a
 * log line. Stated as a table rather than a chain of conditions so a reader can check all
 * four cases in one place.
 */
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
