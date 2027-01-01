import { describe, expect, it } from 'vitest';
import type { WebContentsView } from 'electron';
import { ToolbarStateController } from '../../../src/main/windows/toolbar-state.js';
import type { ReplyControlId } from '../../../src/lib/toolbar-state.js';

const THREAD = 'https://mail.google.com/mail/u/0/#inbox/FMfcgzGxT123456789';
const LIST = 'https://mail.google.com/mail/u/0/#inbox';
const ABSENT: Record<ReplyControlId, boolean> = { reply: false, replyAll: false, forward: false };

/** A view whose only live surface is the webContents the controller reads. */
function fakeView(url: string): WebContentsView {
  return {
    webContents: { getURL: () => url, isDestroyed: () => false },
  } as unknown as WebContentsView;
}

/**
 * A controllable controller that records every native write, DOM read and
 * callback in order. The scan and share-link reads are deferred so a test can
 * answer them whenever it likes, which is what the late-answer races need.
 */
function makeController() {
  const timeline: string[] = [];
  let view = fakeView(LIST);

  const scans: Array<{ resolve: (v: Record<ReplyControlId, boolean>) => void }> = [];
  const shareReads: Array<{ resolve: (v: string | null) => void }> = [];

  const controller = new ToolbarStateController({
    activeView: () => view,
    resolveShareLink: () => {
      timeline.push('shareRead');
      return new Promise((resolve) => shareReads.push({ resolve }));
    },
    setItemEnabled: (id, enabled) => timeline.push(`item:${id}:${enabled}`),
    setShareUrl: (url) => timeline.push(`share:${url}`),
    scanReplyControls: () => {
      timeline.push('scan');
      return new Promise((resolve) => scans.push({ resolve }));
    },
    onThreadStateChanged: (isThread) => timeline.push(`state:${isThread}`),
  });

  return {
    controller,
    timeline,
    scans,
    shareReads,
    atThread: () => {
      view = fakeView(THREAD);
    },
    atList: () => {
      view = fakeView(LIST);
    },
    shareEvents: () => timeline.filter((entry) => entry.startsWith('share:')),
  };
}

/** Drains the microtask queue so an already-answered scan or share read lands. */
async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('ToolbarStateController boolean branch', () => {
  it('enables items, scans the reply controls and reports true, leaving the share link alone', async () => {
    const { controller, timeline, scans } = makeController();

    controller.updateToolbarActionState(true);

    // Synchronously, before the scan answers: the items and the state callback
    // fire in that order, and a true assertion does not touch the share link.
    expect(timeline).toEqual(['item:print:true', 'item:share:true', 'scan', 'state:true']);

    scans[0].resolve({ reply: true, replyAll: false, forward: true });
    await flush();
    expect(timeline).toContain('item:reply:true');
    expect(timeline).toContain('item:replyAll:false');
    expect(timeline).toContain('item:forward:true');
    expect(timeline).toContain('item:replyGroup:true');
    expect(timeline.some((entry) => entry.startsWith('share:'))).toBe(false);
  });

  it('disables items, clears the share link and reports false without scanning on a false assertion', () => {
    const { controller, timeline } = makeController();

    controller.updateToolbarActionState(false);

    expect(timeline).toEqual([
      'item:print:false',
      'item:share:false',
      'share:',
      'item:reply:false',
      'item:replyAll:false',
      'item:forward:false',
      'item:replyGroup:false',
      'state:false',
    ]);
    expect(timeline).not.toContain('scan');
  });
});

describe('ToolbarStateController dead-view branch', () => {
  it('disables everything and clears the share link without reading the DOM', () => {
    const timeline: string[] = [];
    new ToolbarStateController({
      activeView: () => undefined,
      resolveShareLink: () => Promise.resolve(null),
      setItemEnabled: () => timeline.push('item'),
      setShareUrl: () => timeline.push('share'),
      scanReplyControls: () => {
        timeline.push('scan');
        return Promise.resolve(ABSENT);
      },
      onThreadStateChanged: (isThread) => timeline.push(`state:${isThread}`),
    }).updateToolbarActionState();

    expect(timeline).toEqual([
      'item',
      'item',
      'share',
      'item',
      'item',
      'item',
      'item',
      'state:false',
    ]);
    expect(timeline).not.toContain('scan');
  });
});

describe('ToolbarStateController URL branch', () => {
  it('stands a stale fragment-less event down in favour of the live thread URL', () => {
    const { controller, timeline, atThread, scans } = makeController();
    atThread();

    // A document-level navigation commits with no fragment while the view is
    // still on the thread, so the thread state must win.
    controller.updateToolbarActionState('https://mail.google.com/mail/u/0/');

    expect(timeline).toContain('item:print:true');
    expect(timeline).toContain(`share:${THREAD}`);
    expect(timeline).toContain('state:true');
    expect(scans).toHaveLength(1);
  });

  it('clears the share link on a list view and never starts an async read', () => {
    const { controller, timeline, scans, shareReads } = makeController();

    controller.updateToolbarActionState(LIST);

    expect(timeline).toContain('item:print:false');
    expect(timeline).toContain('share:');
    expect(timeline).toContain('state:false');
    expect(scans).toHaveLength(0);
    expect(shareReads).toHaveLength(0);
  });
});

describe('ToolbarStateController generation guards', () => {
  it('ignores a reply-control scan that answers after the selection moved on', async () => {
    const { controller, timeline, atThread, scans } = makeController();
    atThread();

    controller.updateToolbarActionState(THREAD); // generation 1
    controller.updateToolbarActionState(THREAD); // generation 2

    // The older scan answers first; its result must not reach the toolbar.
    const before = timeline.length;
    scans[0].resolve({ reply: true, replyAll: true, forward: true });
    await flush();
    expect(timeline).toHaveLength(before);

    // The newer scan still applies.
    scans[1].resolve({ reply: false, replyAll: false, forward: false });
    await flush();
    expect(timeline).toContain('item:reply:false');
    expect(timeline).toContain('item:replyGroup:false');
  });

  it('does not put a share link back once the thread has been closed', async () => {
    const { controller, atThread, atList, shareReads, shareEvents } = makeController();
    atThread();

    controller.updateToolbarActionState(THREAD); // the thread's share read starts
    atList();
    controller.updateToolbarActionState(LIST); // clears the link and bumps the generation

    shareReads[0].resolve('thread-f:123');
    await flush();

    // The stale page read answered with a real link after the selection left
    // the thread, so only the first push and the later clear were written.
    expect(shareEvents()).toEqual([`share:${THREAD}`, 'share:']);
  });
});
