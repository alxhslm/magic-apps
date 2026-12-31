import type { WebContentsView } from 'electron';
import { DOM_DRIVE_PREAMBLE } from '@magic-apps/core';
import { isThreadUrl } from '../../lib/thread-url.js';

/**
 * Whether the view is already showing `threadId`, by URL or by the rendered thread's
 * own id attributes.
 */
export async function isShowingThread(view: WebContentsView, id: string): Promise<boolean> {
  const wc = view.webContents;
  if (wc.isDestroyed()) return false;
  const url = wc.getURL();
  if (url.includes(id)) return true;
  if (!isThreadUrl(url)) return false;

  try {
    return await wc.executeJavaScript(`
      Boolean(document.querySelector(
        '[data-legacy-thread-id=' + ${JSON.stringify(JSON.stringify(id))} + '],' +
        '[data-legacy-message-id=' + ${JSON.stringify(JSON.stringify(id))} + ']'
      ))
    `);
  } catch {
    return false;
  }
}

/**
 * Routes the view to a thread without disturbing a route Gmail is holding.
 *
 * Returns false when settings, a dialog, or unsaved work refuses the route, so the
 * caller can leave the action for later rather than overwrite what the user is writing.
 */
export async function routeToThread(
  view: WebContentsView,
  threadId: string,
  timeoutMs = 5000,
): Promise<boolean> {
  const wc = view.webContents;
  const beforeTitle = wc.getTitle();

  let beforePermId: string | null;
  try {
    const routed = await wc.executeJavaScript(`
      (() => {
        if (location.hash.startsWith('#settings')) return false;
        if (document.querySelector('[role="dialog"], [role="alertdialog"]') !== null) return false;
        const active = document.activeElement;
        if (active && (
          active.tagName === 'INPUT' ||
          active.tagName === 'TEXTAREA' ||
          active.isContentEditable ||
          active.getAttribute('role') === 'textbox'
        )) {
          return false;
        }
        const textboxes = document.querySelectorAll('div[role="textbox"][contenteditable="true"]');
        for (const box of textboxes) {
          if ((box.textContent || '').trim().length > 0) return false;
        }

        const h2 = document.querySelector('h2[data-thread-perm-id]');
        const prevPermId = h2 ? h2.getAttribute('data-thread-perm-id') : null;
        window.__magimailPrevHash = location.hash;
        location.hash = '#inbox/' + ${JSON.stringify(threadId)};
        return prevPermId || '';
      })();
    `);
    if (routed === false) return false;
    beforePermId = typeof routed === 'string' && routed.length > 0 ? routed : null;
  } catch {
    return false;
  }

  const deadline = Date.now() + Math.max(0, timeoutMs);
  let baseline = beforeTitle;
  while (!wc.isDestroyed()) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;

    const moved = await wc
      .executeJavaScript(
        `
      ${DOM_DRIVE_PREAMBLE}
      (async () => {
        const there = await waitUntil(() => document.title !== ${JSON.stringify(baseline)}, {
          timeoutMs: ${remaining},
          label: 'thread-route',
        });
        return there ? document.title : false;
      })()
    `,
      )
      .catch(() => false);

    if (moved === false || wc.isDestroyed()) return false;
    if (isThreadUrl(wc.getURL())) {
      const targetIdJson = JSON.stringify(JSON.stringify(threadId));
      const prevPermJson = JSON.stringify(beforePermId);
      const domReady = await wc
        .executeJavaScript(
          `
        ${DOM_DRIVE_PREAMBLE}
        waitUntil(
          () => {
            const isVisible = (node) =>
              typeof node.checkVisibility === 'function'
                ? node.checkVisibility()
                : node.offsetParent !== null ||
                  (node.offsetWidth || 0) > 0 ||
                  (node.offsetHeight || 0) > 0;
            const targetH2 = Array.from(document.querySelectorAll(
              '[data-legacy-thread-id=' + ${targetIdJson} + '] h2, ' +
              '[data-legacy-message-id=' + ${targetIdJson} + '] h2'
            )).some(isVisible);
            if (targetH2) return true;
            const prevPermId = ${prevPermJson};
            return Array.from(
              document.querySelectorAll('h2[data-thread-perm-id], [data-legacy-thread-id] h2')
            ).some((h2) => {
              if (!isVisible(h2)) return false;
              if (!prevPermId) return true;
              return h2.getAttribute('data-thread-perm-id') !== prevPermId;
            });
          },
          { quietMs: 0, timeoutMs: ${Math.max(100, deadline - Date.now())}, label: 'thread-dom' },
        )
      `,
        )
        .catch(() => false);
      return Boolean(domReady);
    }
    baseline = typeof moved === 'string' ? moved : baseline;
  }
  return false;
}

/** Puts the view back on the route it was on before `routeToThread` changed the hash. */
export async function restorePreviousRoute(
  view: WebContentsView,
  targetThreadId?: string,
): Promise<void> {
  const target = JSON.stringify(targetThreadId ?? null);
  try {
    await view.webContents.executeJavaScript(`
      (() => {
        const prev = window.__magimailPrevHash;
        delete window.__magimailPrevHash;

        const target = ${target};
        if (target) {
          const onTarget =
            location.hash.includes(target) ||
            document.querySelector(
              '[data-legacy-thread-id=' + JSON.stringify(target) + '],' +
              '[data-legacy-message-id=' + JSON.stringify(target) + ']'
            ) !== null;
          if (!onTarget) return;
        }

        if (prev && prev !== location.hash) location.hash = prev;
      })();
    `);
  } catch {
    // Ignore if view destroyed
  }
}
