import { isThreadUrl } from './thread-url.js';

/**
 * Toolbar items that only make sense with a message open.
 *
 * Reply, Reply All and Forward act on an open message, so they are greyed out
 * on a list view alongside Print and Share. Archive, Delete and Mark Read stay
 * enabled because they act on a list selection too. `replyGroup` is the
 * segmented Reply/Reply All/Forward group, which carries its own identifier.
 */
export const THREAD_ONLY_TOOLBAR_ITEMS = ['print', 'share'] as const;

/**
 * The reply controls, keyed by toolbar item id.
 *
 * These are enabled from what the open thread actually renders rather than from
 * the URL, because presence varies per thread: Gmail omits reply-to-all when a
 * message has a single recipient, and a lit-up button that silently does
 * nothing is worse than a greyed one.
 */
export const REPLY_CONTROLS = ['reply', 'replyAll', 'forward'] as const;
export type ReplyControlId = (typeof REPLY_CONTROLS)[number];

/** The segmented Reply/Reply to all/Forward group, enabled if any member is. */
export const REPLY_GROUP_TOOLBAR_ITEM = 'replyGroup';

/**
 * The URL the toolbar state should be read from when a navigation event lands.
 *
 * A document-level or in-page navigation can commit with a URL that carries no
 * thread hash while the view has already moved to an authentic thread. Reading
 * the stale event literally would disable the thread-only controls for an open
 * thread, so the live URL stands in whenever it is the threaded one and the
 * event's is not.
 */
export function effectiveToolbarUrl(
  eventUrl: string,
  liveUrl: string,
  isThreadUrlFn: (url: string) => boolean = isThreadUrl,
): string {
  if (!isThreadUrlFn(eventUrl) && isThreadUrlFn(liveUrl)) return liveUrl;
  return eventUrl;
}

/**
 * What a route enables on the toolbar: the thread-only items and the share link.
 *
 * A thread route enables Print and Share and offers its own URL to the share
 * picker; a list view disables both and clears the link. The share link follows
 * the effective URL so the picker is never offering the thread the user left.
 */
export interface ToolbarItemState {
  /** Whether the thread-only items and reply controls should be enabled. */
  isThread: boolean;
  /** The URL the share picker should offer, empty when no thread is open. */
  shareUrl: string;
}

export function toolbarStateForUrl(
  effectiveUrl: string,
  isThreadUrlFn: (url: string) => boolean = isThreadUrl,
): ToolbarItemState {
  const isThread = isThreadUrlFn(effectiveUrl);
  return { isThread, shareUrl: isThread ? effectiveUrl : '' };
}

/**
 * Whether the reply-control group is on screen, from what its members render.
 *
 * The group is behind the enablement of its members: some messages have no
 * reply-to-all, so only the sum of the three decides the group's item.
 */
export function replyGroupEnabled(present: Record<ReplyControlId, boolean>): boolean {
  return present.reply || present.replyAll || present.forward;
}
