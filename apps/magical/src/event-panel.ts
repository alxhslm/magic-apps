/**
 * Which dialog on a Calendar page is the event on screen, if any.
 *
 * Calendar draws two dialogs that both carry a `data-eventid`, and only one of them is the
 * event the user is looking at:
 *
 * - **the detail panel**, opened from a chip, which *is* the event it names;
 * - **the event editor**, which is a form. The id inside it names the draft being written,
 *   and for a new event that draft does not exist yet. Offering it would let Share hand out
 *   a link to an event that has never been saved.
 *
 * A form is the editor; a dialog with no fields to type into is the panel.
 *
 * Pure and DOM-typed so a suite can call it, because the preload that uses it is a page script
 * nothing here can drive. `calendar-preload.ts` passes the live document; the suite passes the
 * two shapes captured from a real Calendar page.
 */

/** A page-drawn id: an `eid`, and a task's or working location's composite, use this alphabet. */
const EVENT_ID = /^[A-Za-z0-9_-]+$/;

/** The subset of an element this needs, so a test can pass a plain object. */
export interface DialogLike {
  querySelector(selector: string): EventTargetLike | null;
  querySelectorAll(selector: string): ArrayLike<EventTargetLike>;
}

export interface EventTargetLike {
  getAttribute(name: string): string | null;
}

/**
 * Fields to type into, which the editor has and a detail panel does not.
 *
 * This is the discriminator rather than the panel's own Edit control, because that control
 * answers a question about the *calendar*: an event on a read-only calendar cannot be edited,
 * so its panel offers no Edit control either, and testing for one would leave Share dimmed on
 * exactly the events that must stay shareable.
 */
const FORM_FIELDS = 'input, textarea, [contenteditable="true"]';

/**
 * The event id a dialog names, or null when the dialog is not an event's detail panel.
 *
 * `null` covers every other dialog: a compose form, the event editor, a task's panel. A
 * task's or a working location's panel still reports its id, which the caller then filters
 * with `isShareableEid`; that is a different question from whether the dialog is a panel.
 */
export function dialogEventId(dialog: DialogLike | null): string | null {
  if (!dialog) return null;

  // A form rather than a panel, whatever id it carries. That is the editor, and for a new
  // event the id inside it names a draft that has never been saved.
  if (dialog.querySelector(FORM_FIELDS)) return null;

  const id = dialog.querySelector('[data-eventid]')?.getAttribute('data-eventid');
  return id && EVENT_ID.test(id) ? id : null;
}

/** The document surface `dialogEventId` needs, so the caller passes `document` in. */
export interface DocumentLike {
  querySelector(selector: string): DialogLike | null;
}

/** The event id the open detail panel names, or null when no panel is open. */
export function openPanelEventId(doc: DocumentLike): string | null {
  return dialogEventId(doc.querySelector('[role="dialog"]'));
}
