/**
 * Which dialog on a Calendar page is the event on screen.
 *
 * Calendar draws two dialogs carrying a `data-eventid`: a detail panel is the event it names,
 * and the editor is a form whose id names a draft, unsaved for a new event. So a dialog holding
 * no field to type into is the panel. `docs/magical/actions.md` has the rest.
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
 * Not the panel's Edit control: an event on a read-only calendar has none, and can still be
 * shared.
 */
const FORM_FIELDS = 'input, textarea, [contenteditable="true"]';

/**
 * The event id a dialog names, or null when the dialog is not a detail panel. A task's panel
 * reports its id here; whether that id can be shared is `isShareableEid`'s question.
 */
export function dialogEventId(dialog: DialogLike | null): string | null {
  if (!dialog) return null;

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
