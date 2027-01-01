import type { WebContentsView } from 'electron';
import { DOM_DRIVE_PREAMBLE, viewIsAlive } from '@magic-apps/core';
import { domAction } from '../../lib/dom-labels.js';
import {
  REPLY_CONTROLS,
  REPLY_GROUP_TOOLBAR_ITEM,
  THREAD_ONLY_TOOLBAR_ITEMS,
  effectiveToolbarUrl,
  replyGroupEnabled,
  toolbarStateForUrl,
  type ReplyControlId,
} from '../../lib/toolbar-state.js';

/**
 * The window side of the toolbar state, reached only through the port.
 *
 * The enablement rules live in `lib/toolbar-state.ts`; the reply-control DOM scan
 * and the native item writes are injected so a test can pin the decision and
 * ordering logic without a view or the addon. The real scan and native calls are
 * wired in by `AccountsManager`, which also owns the active view and the
 * share-link reader.
 */
export interface ToolbarStatePort {
  /** The view currently on screen, or undefined when none is attached. */
  activeView: () => WebContentsView | undefined;
  /** Resolves the shareable link for the open thread, a page round trip. */
  resolveShareLink: () => Promise<string | null>;
  /** Enables or greys a single native toolbar item. */
  setItemEnabled: (itemId: string, enabled: boolean) => void;
  /** Hands the native share picker the link it should offer; empty clears it. */
  setShareUrl: (url: string) => void;
  /** Reads which of Gmail's reply controls the open thread currently renders. */
  scanReplyControls: () => Promise<Record<ReplyControlId, boolean>>;
  /** Reported on every toolbar state change, so the application menu can follow. */
  onThreadStateChanged?: (isThread: boolean) => void;
}

export class ToolbarStateController {
  private readonly port: ToolbarStatePort;
  /** Stops an older reply-control scan from overwriting a newer one. */
  private replyControlScan = 0;
  /** Bumped on every share link pushed, so a late page read cannot replace a newer one. */
  private shareUrlGeneration = 0;

  constructor(port: ToolbarStatePort) {
    this.port = port;
  }

  /**
   * Mirror the view's thread state onto the native toolbar items.
   *
   * A `target` of `true`/`false` is an assertion of the thread state from
   * outside navigation (used on themed flows); a string or no argument reads
   * the view's URL. An event URL with no thread that lands while the view is
   * still on a thread is stood down in favour of the live URL.
   */
  public updateToolbarActionState(target?: boolean | string): void {
    if (typeof target === 'boolean') {
      this.setThreadOnlyItemsEnabled(target);
      if (!target) this.port.setShareUrl('');
      this.refreshReplyControls(target);
      this.port.onThreadStateChanged?.(target);
      return;
    }

    const view = this.port.activeView();
    if (!viewIsAlive(view)) {
      this.setThreadOnlyItemsEnabled(false);
      this.port.setShareUrl('');
      this.refreshReplyControls(false);
      this.port.onThreadStateChanged?.(false);
      return;
    }

    const eventUrl = typeof target === 'string' ? target : view.webContents.getURL();
    const liveUrl = view.webContents.getURL();
    const effectiveUrl = effectiveToolbarUrl(eventUrl, liveUrl);
    const { isThread, shareUrl } = toolbarStateForUrl(effectiveUrl);
    this.setThreadOnlyItemsEnabled(isThread);
    this.pushShareUrl(shareUrl);
    this.refreshReplyControls(isThread);
    this.port.onThreadStateChanged?.(isThread);
  }

  /**
   * Enable each reply control according to whether the thread renders it.
   *
   * One DOM scan reports all three, and one write applies them, so the controls
   * cannot disagree with each other or with a scan still in flight. The scan
   * waits briefly because Gmail draws these a beat after the thread body; a
   * newer scan supersedes an older one, since the selection can move on while
   * one is waiting.
   */
  private refreshReplyControls(isThread: boolean): void {
    const generation = (this.replyControlScan += 1);

    if (!isThread) {
      this.setReplyControlsEnabled({ reply: false, replyAll: false, forward: false });
      return;
    }

    void this.port
      .scanReplyControls()
      .then((present) => {
        if (generation !== this.replyControlScan) return;
        this.setReplyControlsEnabled(present);
      })
      .catch(() => {
        this.setReplyControlsEnabled({ reply: false, replyAll: false, forward: false });
      });
  }

  /**
   * Keep the native share picker's link current.
   *
   * The picker reads its items synchronously, so the link is pushed as the
   * selection changes rather than resolved on click. The view URL goes over
   * immediately so the picker is never stale, then the shareable link replaces
   * it once the thread's own id has been read from the page.
   */
  private pushShareUrl(url: string): void {
    this.port.setShareUrl(url);
    // Bumped before the early return as well, so clearing the link for a list view cancels a
    // read still in flight for the thread the user has left.
    const generation = (this.shareUrlGeneration += 1);
    if (!url) return;

    // The page read is a round trip, so a reply can land after the selection has moved. The
    // generation is compared before writing, the same way the reply-control scan does, so a
    // late answer for the last thread cannot replace the link for this one.
    void this.port
      .resolveShareLink()
      .then((link) => {
        if (!link || generation !== this.shareUrlGeneration) return;
        this.port.setShareUrl(link);
      })
      .catch(() => {
        // Keep the view URL already pushed above.
      });
  }

  private setThreadOnlyItemsEnabled(enabled: boolean): void {
    for (const id of THREAD_ONLY_TOOLBAR_ITEMS) {
      this.port.setItemEnabled(id, enabled);
    }
  }

  private setReplyControlsEnabled(present: Record<ReplyControlId, boolean>): void {
    for (const id of REPLY_CONTROLS) {
      this.port.setItemEnabled(id, present[id]);
    }

    // The group is its own toolbar item, so it needs setting separately from its
    // members: off only when none of them is available.
    this.port.setItemEnabled(REPLY_GROUP_TOOLBAR_ITEM, replyGroupEnabled(present));
  }
}

/**
 * Which of Gmail's reply controls the open thread currently renders.
 *
 * Polls briefly rather than concluding from one look, because the controls
 * appear shortly after the thread body. It settles as soon as any of them is
 * found, so a thread that offers all three is not delayed by one that offers
 * none.
 */
export async function scanReplyControlsFromView(
  view: WebContentsView | undefined,
): Promise<Record<ReplyControlId, boolean>> {
  const absent: Record<ReplyControlId, boolean> = {
    reply: false,
    replyAll: false,
    forward: false,
  };
  if (!viewIsAlive(view)) return absent;

  try {
    return await view.webContents.executeJavaScript(`
      ${DOM_DRIVE_PREAMBLE}
      (async () => {
        const actions = ${JSON.stringify(
          Object.fromEntries(REPLY_CONTROLS.map((id) => [id, domAction(id)])),
        )};

        const scan = () => {
          const found = {};
          for (const [id, action] of Object.entries(actions)) {
            found[id] = findAction(document, action).el !== null;
          }
          return found;
        };

        // The controls arrive after the thread body, so wait for any of them to
        // appear rather than polling a fixed twelve times and reading "none" off a
        // slow render.
        const found = await waitUntil(() => {
          const result = scan();
          return result.reply || result.replyAll || result.forward ? result : null;
        }, { quietMs: 0, timeoutMs: 10000, label: 'reply-controls' });
        return found || scan();
      })();
    `);
  } catch {
    return absent;
  }
}
