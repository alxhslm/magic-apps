import { describe, expect, it } from 'vitest';
import {
  REPLY_CONTROLS,
  REPLY_GROUP_TOOLBAR_ITEM,
  THREAD_ONLY_TOOLBAR_ITEMS,
  effectiveToolbarUrl,
  replyGroupEnabled,
  toolbarStateForUrl,
} from '../../src/lib/toolbar-state.js';

const THREAD = 'https://mail.google.com/mail/u/0/#inbox/FMfcgzGxT123456789';
const LIST = 'https://mail.google.com/mail/u/0/#inbox';

/** Thread route gate under test control, so the rule does not depend on the URL parser. */
const isThread = (url: string) => url === THREAD;

describe('effectiveToolbarUrl', () => {
  it('stands a stale fragment-less navigation down in favour of the live thread', () => {
    // A document-level HTTP navigation (did-navigate) arrives with a URL carrying no
    // thread hash while the view has already moved to a thread.
    expect(effectiveToolbarUrl('https://mail.google.com/mail/u/0/', THREAD, isThread)).toBe(THREAD);
  });

  it('keeps the event URL when the live URL is not a thread', () => {
    expect(effectiveToolbarUrl(LIST, LIST, isThread)).toBe(LIST);
  });

  it('keeps the event URL when it already names a thread', () => {
    expect(effectiveToolbarUrl(THREAD, THREAD, isThread)).toBe(THREAD);
  });

  it('reads a real thread with the default parser', () => {
    expect(effectiveToolbarUrl('https://mail.google.com/mail/u/0/', THREAD)).toBe(THREAD);
  });
});

describe('toolbarStateForUrl', () => {
  it('enables the thread-only items and offers the URL to the share picker on a thread', () => {
    expect(toolbarStateForUrl(THREAD, isThread)).toEqual({ isThread: true, shareUrl: THREAD });
  });

  it('disables the thread-only items and clears the share link on a list view', () => {
    expect(toolbarStateForUrl(LIST, isThread)).toEqual({ isThread: false, shareUrl: '' });
  });
});

describe('replyGroupEnabled', () => {
  it('stays enabled while any member renders', () => {
    expect(replyGroupEnabled({ reply: true, replyAll: false, forward: false })).toBe(true);
    expect(replyGroupEnabled({ reply: false, replyAll: true, forward: false })).toBe(true);
    expect(replyGroupEnabled({ reply: false, replyAll: false, forward: true })).toBe(true);
  });

  it('goes off only when none of its members renders', () => {
    expect(replyGroupEnabled({ reply: false, replyAll: false, forward: false })).toBe(false);
  });
});

describe('toolbar item catalogue', () => {
  it('names the response controls in the order the scan reports them', () => {
    expect([...REPLY_CONTROLS]).toEqual(['reply', 'replyAll', 'forward']);
  });

  it('lists only the items that need an open message', () => {
    expect([...THREAD_ONLY_TOOLBAR_ITEMS]).toEqual(['print', 'share']);
  });

  it('spells the group identifier separately from its members', () => {
    expect(REPLY_GROUP_TOOLBAR_ITEM).toBe('replyGroup');
  });
});
