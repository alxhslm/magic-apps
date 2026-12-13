import { describe, it, expect } from 'vitest';
import {
  dialogEventId,
  openPanelEventId,
  type DialogLike,
  type EventTargetLike,
} from '../src/event-panel.js';

/**
 * Which dialog is the event on screen.
 *
 * Both shapes were captured from a live Calendar page, once with an event's detail panel open
 * and once with the event editor. They differ in one way that holds for every event: the
 * editor is a **form**, with a title box and date and time fields, and a panel has nothing to
 * type into.
 *
 * The first rule here was the panel's own Edit control, and it was wrong for a reason worth
 * keeping in the tests: an event on a read-only calendar cannot be edited, so its panel offers
 * no Edit control either. Testing for one would have left Share dimmed on exactly the events
 * that must stay shareable.
 */
const PANEL_ID = 'Xzg4czNnaGE2cGx';
const EDITOR_ID = 'NG4zOTdjYXBw';

const element = (attrs: Record<string, string | null>): EventTargetLike => ({
  getAttribute: (name: string) => attrs[name] ?? null,
});

/** A dialog holding the given event ids, and whether it also holds form fields. */
function dialog(options: { ids?: string[]; form?: boolean } = {}): DialogLike {
  const ids = options.ids ?? [];
  return {
    querySelector: (selector: string) => {
      if (selector === '[data-eventid]') {
        return ids.length ? element({ 'data-eventid': ids[0] }) : null;
      }
      if (selector === 'input, textarea, [contenteditable="true"]') {
        return options.form ? element({ tagName: 'input' }) : null;
      }
      return null;
    },
    querySelectorAll: () => [],
  };
}

const doc = (open: DialogLike | null) => ({
  querySelector: (selector: string) => (selector === '[role="dialog"]' ? open : null),
});

describe('openPanelEventId', () => {
  it('names the event a detail panel is showing', () => {
    // The panel as the page drew it: its own id among four, and no fields to type into.
    expect(openPanelEventId(doc(dialog({ ids: [PANEL_ID, 'a', 'b', 'c'] })))).toBe(PANEL_ID);
  });

  it('names a read-only calendar’s event, which has no Edit control to find', () => {
    // The case the old rule got wrong: no editing, still shareable.
    expect(openPanelEventId(doc(dialog({ ids: [PANEL_ID] })))).toBe(PANEL_ID);
  });

  it('names nothing while the event editor is open', () => {
    // The editor as the page drew it: one id, the draft being written, and a form around it.
    // Reporting this id is what enabled Share on an unsaved event.
    expect(openPanelEventId(doc(dialog({ ids: [EDITOR_ID], form: true })))).toBeNull();
  });

  it('names nothing when a panel has become the editor in place', () => {
    // Clicking Edit on a panel replaces it with the form on the same dialog, so the ids are
    // unchanged and only the form tells them apart.
    expect(openPanelEventId(doc(dialog({ ids: [PANEL_ID], form: true })))).toBeNull();
  });

  it('names nothing when no dialog is open', () => {
    expect(openPanelEventId(doc(null))).toBeNull();
  });

  it('names nothing for a dialog with no event id', () => {
    expect(openPanelEventId(doc(dialog({})))).toBeNull();
    expect(openPanelEventId(doc(dialog({ form: true })))).toBeNull();
  });

  it('still names a task’s panel, which the caller filters as unshareable', () => {
    // A task's panel is a panel, so this reports its id and `isShareableEid` is what refuses
    // it. One predicate answering both would be wrong in one direction or the other.
    expect(openPanelEventId(doc(dialog({ ids: ['ttb_abc123'] })))).toBe('ttb_abc123');
  });
});

describe('dialogEventId', () => {
  it('refuses an id that is not page-drawn, whatever the dialog holds', () => {
    expect(dialogEventId(dialog({ ids: ['not a valid id!'] }))).toBeNull();
  });

  it('reads nothing from a null dialog', () => {
    expect(dialogEventId(null)).toBeNull();
  });
});
