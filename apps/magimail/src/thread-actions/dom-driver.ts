import type { WebContentsView } from 'electron';
import type { AccountId } from '@magic-apps/core';
import { DOM_DRIVE_PREAMBLE, type DomClickResult } from '@magic-apps/core';
import { createLogger } from '@magic-apps/core/logger';
import { DOM_ACTION_MAP } from '../dom-labels.js';
import { isShowingThread, restorePreviousRoute, routeToThread } from './navigation.js';
import type { ThreadActionDriver, TriageAction } from './types.js';

const log = createLogger('DomActionDriver');
const THREAD_TOOLBAR_ACTIONS = new Set<string>(['archive', 'trash', 'markRead', 'markUnread']);

export interface DomThreadActionHost {
  /**
   * Wakes the account's view for the action and hands back the release that puts it
   * back to sleep. Undefined when the account is unknown or Gmail never became ready.
   */
  wake: (
    accountId: AccountId,
    options?: { initialUrl?: string },
  ) => Promise<{ view: WebContentsView; release: () => void } | undefined>;
  /** A press the view refused, to retry once the editor is free. */
  onActionHeld?: (accountId: AccountId, threadId: string, action: TriageAction) => void;
}

export class DomThreadActionDriver implements ThreadActionDriver {
  constructor(private readonly host: DomThreadActionHost) {}

  /**
   * Drives the account's own view, waking it first.
   *
   * Waking lives here so the direct write is tried before a renderer is built. The view
   * argument is ignored.
   */
  public async perform(
    _view: WebContentsView | undefined,
    accountId: AccountId,
    threadId: string,
    action: TriageAction,
  ): Promise<boolean> {
    const woken = await this.host.wake(accountId, {
      initialUrl: `https://mail.google.com/mail/u/0/#inbox/${threadId}`,
    });
    if (!woken) return false;
    const { view, release } = woken;

    try {
      return await this.performInView(view, accountId, threadId, action);
    } finally {
      release();
    }
  }

  private async performInView(
    view: WebContentsView,
    accountId: AccountId,
    threadId: string,
    action: TriageAction,
  ): Promise<boolean> {
    // 1. Avoid navigating if already showing this thread
    if (await isShowingThread(view, threadId)) {
      if (action === 'markRead') return true;
      return await this.clickThreadControl(view, action);
    }

    // 2. Route view to thread
    const routed = await routeToThread(view, threadId);
    if (!routed) {
      log.info(`Held ${action} on thread until view is free`);
      this.host.onActionHeld?.(accountId, threadId, action);
      await restorePreviousRoute(view, threadId);
      return false;
    }

    // 3. Mark read is accomplished simply by routing to the thread
    if (action !== 'markRead') {
      await this.clickThreadControl(view, action);
    }

    // 4. Restore previous route
    await restorePreviousRoute(view, threadId);
    return true;
  }

  private async clickThreadControl(view: WebContentsView, action: TriageAction): Promise<boolean> {
    const domActionName = action;
    if (!THREAD_TOOLBAR_ACTIONS.has(domActionName)) return false;
    const actionEntry = DOM_ACTION_MAP.actions[domActionName];
    if (!actionEntry) return false;

    let result: DomClickResult | boolean | undefined;
    try {
      result = await view.webContents.executeJavaScript(`
        (async () => {
          ${DOM_DRIVE_PREAMBLE}

          const LIVE = '[role="alert"], [aria-live="polite"], [aria-live="assertive"], [role="status"]';
          const announcement = () =>
            Array.from(document.querySelectorAll(LIVE)).map((el) => el.textContent || '').join('\\u0000');

          const before = announcement();

          const found = await waitUntil(() => {
            const hit = findAction(document, ${JSON.stringify(actionEntry)});
            return hit.el ? hit : null;
          }, { quietMs: 0, timeoutMs: 5000, label: 'thread-control' });
          if (!found) {
            return { ok: false, reason: 'no_element', selector: null, elapsedMs: 0 };
          }

          return await clickAndConfirm(
            found.el,
            (target) => {
              const spoke = announcement() !== before;
              const btnGone = !target || !document.body.contains(target) || target.offsetParent === null;
              return spoke || btnGone;
            },
            { timeoutMs: 5000, quietMs: 250, label: ${JSON.stringify(action)}, selector: found.matchedBy }
          );
        })()
      `);
    } catch (err) {
      log.error(`Could not drive the ${action} control in the open thread:`, err);
      return false;
    }

    const isOk =
      typeof result === 'object' && result !== null
        ? Boolean(result.ok)
        : result !== undefined
          ? Boolean(result)
          : true;

    if (!isOk) {
      log.warn(`Gmail never confirmed ${action}; restoring route anyway`);
      return false;
    }

    log.info(`Confirmed ${action} control in open thread`);
    return true;
  }
}
