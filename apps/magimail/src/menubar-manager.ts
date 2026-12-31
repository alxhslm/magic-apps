import { parseAccountId, type AccountConfig, type AccountId } from '@magic-apps/core';
import type { AppSettings } from './settings-store.js';
import {
  hideTray,
  pushTray,
  pushTrayMessages as pushAddonTrayMessages,
  pushTrayVerificationCode,
  showTray,
} from './native-addon.js';
import { createLogger } from '@magic-apps/core/logger';
import { asThreadAction, TRIAGE_ACTIONS, type ThreadAction } from './accounts-manager.js';
import type { TriageAction } from './thread-actions/types.js';
import type { VerificationCodeItem } from './mailbox/types.js';
import {
  buildTrayMessagesPayload,
  buildTrayPayload,
  type TrayMessageItem,
} from './tray-payload.js';

const log = createLogger('MenuBar');

/** Parses an account id from a tray payload and warns when a required one is unusable. */
function trayAccountId(
  params: Record<string, unknown>,
  method: string,
  required = true,
): AccountId | undefined {
  const raw = params.accountId;
  const accountId = parseAccountId(raw);
  if (accountId) return accountId;
  if (required || (raw !== undefined && raw !== null)) {
    log.warn(
      `Dropping ${method}: ${raw === undefined || raw === null ? 'no account id' : 'invalid account id'}`,
    );
  }
  return undefined;
}

/** Reads the settings, injected so the manager never reaches for the file itself. */
export interface MenuBarSettings {
  loadSettings: () => Pick<AppSettings, 'menuBarUnreadDisplay'>;
}

export type TrayEventHandler = (method: string, params: Record<string, unknown>) => void;

export interface TrayEventHandlerDeps {
  getMainWindow: () => { show: () => void; focus: () => void } | null;
  getAccountsManager: () => {
    switchAccount: (id: AccountId) => void;
    triggerMailAction: (
      action:
        | 'archive'
        | 'trash'
        | 'markRead'
        | 'markUnread'
        | 'compose'
        | 'reply'
        | 'replyAll'
        | 'forward',
      accountId?: AccountId,
    ) => void | Promise<unknown>;
    performThreadAction: (
      accountId: AccountId,
      threadId: string,
      action: ThreadAction,
    ) => Promise<unknown>;
    openInAccount?: (accountId: AccountId | undefined, url: string) => void;
  } | null;
  composeWithoutAccount?: () => Promise<void>;
  /**
   * Builds the main window when an entry point arrives with none, so there is a manager to
   * act through. The account is named so the view that loads is the one the action is about.
   */
  ensureWindow?: (accountId?: AccountId, options?: { show?: boolean }) => void;
  /**
   * Runs a triage action across the window boundary.
   *
   * Triage builds no window of its own accord: the direct write is tried first, and only one it
   * cannot do builds one in the background. `ensureWindow` is for everything that asks to look
   * at something, which triage does not.
   */
  routeThreadAction?: (
    accountId: AccountId,
    threadId: string,
    action: TriageAction,
  ) => Promise<unknown>;
  requestImmediatePoll?: (accountId?: AccountId) => void;
  pollAllNow?: () => Promise<unknown>;
  sendMessages?: (accountId: AccountId) => void | Promise<void>;
  openSettings?: () => void;
  quitApp?: () => void;
}

/**
 * Owns the menu bar status item: its lifecycle, the data it last carried and the events the
 * popover raises.
 *
 * `account-surfaces.ts` publishes the tray, the widget cache and the dock badge together, so the
 * tray's data is handed in here and this class writes no other surface.
 */
export class MenuBarManager {
  private trayCreated = false;
  private cachedTrayData: {
    accounts: AccountConfig[];
    totalUnread: number;
    isOffline?: boolean;
    isRestricted?: boolean;
  } = {
    accounts: [],
    totalUnread: 0,
    isOffline: false,
    isRestricted: false,
  };
  private lastTrayUpdatePayloadJson: string | null = null;
  private lastVerificationCodePayloadJson: string | null = null;
  /**
   * The popover's own events, handed to the addon once.
   *
   * The item lives in this process, so a click, a triage action or a request for an account's
   * messages arrives as a call back into here.
   */
  private readonly onEvent: TrayEventHandler = (method, params) => {
    this.handleTrayEvent(method, params);
  };

  constructor(
    private readonly settings: MenuBarSettings,
    private readonly deps: TrayEventHandlerDeps,
  ) {}

  /**
   * Puts the item in the menu bar, drawn by this process.
   */
  public createTray(): void {
    if (this.trayCreated) return;

    if (!showTray(this.onEvent)) {
      // Every later update returns early too, so the status item stays absent
      // rather than empty; without this the only symptom is an empty menu bar.
      log.warn('The native addon is not loaded; the status item cannot be shown');
      return;
    }

    this.trayCreated = true;
    this.lastTrayUpdatePayloadJson = null;
    this.lastVerificationCodePayloadJson = null;
  }

  private sendTrayUpdate(
    accounts: AccountConfig[],
    totalUnread: number,
    options?: { isOffline?: boolean; isRestricted?: boolean },
  ): void {
    const current = this.settings.loadSettings();
    const payload = buildTrayPayload({
      accounts,
      totalUnread,
      unreadDisplay: current.menuBarUnreadDisplay,
      isOffline: options?.isOffline ?? this.cachedTrayData.isOffline ?? false,
      isRestricted: options?.isRestricted ?? this.cachedTrayData.isRestricted ?? false,
    });

    const payloadJson = JSON.stringify(payload);
    if (payloadJson === this.lastTrayUpdatePayloadJson) {
      return;
    }
    this.lastTrayUpdatePayloadJson = payloadJson;

    pushTray(payload);
  }

  public updateTrayData(
    accounts: AccountConfig[],
    totalUnread: number,
    options?: { isOffline?: boolean; isRestricted?: boolean },
  ): void {
    const isOffline = options?.isOffline ?? this.cachedTrayData.isOffline ?? false;
    const isRestricted = options?.isRestricted ?? this.cachedTrayData.isRestricted ?? false;
    this.cachedTrayData = { accounts, totalUnread, isOffline, isRestricted };

    if (this.trayCreated) {
      this.sendTrayUpdate(accounts, totalUnread, { isOffline, isRestricted });
    }
  }

  public updateVerificationCode(code: VerificationCodeItem | null): void {
    if (!this.trayCreated) return;

    const payload = code
      ? {
          code: code.code,
          service: code.service,
          subject: code.subject,
          from: code.from,
          messageId: code.messageId,
          threadId: code.threadId,
          accountId: code.accountId,
          receivedAt: code.receivedAt,
        }
      : {};

    const payloadJson = JSON.stringify(payload);
    if (payloadJson === this.lastVerificationCodePayloadJson) {
      return;
    }
    this.lastVerificationCodePayloadJson = payloadJson;

    pushTrayVerificationCode(payload);
  }

  public getTrayData(): {
    accounts: AccountConfig[];
    totalUnread: number;
    isRestricted?: boolean;
  } {
    return this.cachedTrayData;
  }

  public getPopoverWindow(): null {
    // The popover is drawn in Swift, so there is no Electron window to hand back.
    return null;
  }

  public isTrayCreated(): boolean {
    return this.trayCreated;
  }

  public destroyTray(): void {
    if (!this.trayCreated) return;
    this.trayCreated = false;
    this.lastTrayUpdatePayloadJson = null;
    this.lastVerificationCodePayloadJson = null;

    hideTray();
  }

  public pushTrayMessages(accountId: AccountId, messages: TrayMessageItem[]): void {
    pushAddonTrayMessages(buildTrayMessagesPayload(accountId, messages));
  }

  /**
   * Handles one tray event, raised by the popover the addon draws in this process.
   */
  public handleTrayEvent(method: string, params: Record<string, unknown>): boolean {
    const deps = this.deps;

    switch (method) {
      case 'tray.openApp': {
        deps.ensureWindow?.(undefined, { show: true });
        const win = deps.getMainWindow();
        if (win) {
          win.show();
          win.focus();
        }
        return true;
      }

      case 'tray.compose': {
        const accountId = trayAccountId(params, 'tray.compose', false);
        // Composing asks to look at something, so the window is raised — and it has to exist
        // before there is a view to compose in.
        deps.ensureWindow?.(accountId, { show: true });
        const win = deps.getMainWindow();
        if (win) {
          win.show();
          win.focus();
        }
        const accountsManager = deps.getAccountsManager();
        if (accountId) {
          accountsManager?.switchAccount(accountId);
          accountsManager?.triggerMailAction('compose', accountId);
        } else {
          void deps.composeWithoutAccount?.();
        }
        return true;
      }

      case 'tray.showAccount': {
        const accountId = trayAccountId(params, 'tray.showAccount');
        if (!accountId) return true;
        deps.ensureWindow?.(accountId, { show: true });
        const win = deps.getMainWindow();
        if (win) {
          win.show();
          win.focus();
        }
        if (accountId) {
          deps.getAccountsManager()?.switchAccount(accountId);
        }
        return true;
      }

      case 'tray.showThread': {
        const accountId = trayAccountId(params, 'tray.showThread');
        const threadId = params.threadId as string;
        if (!accountId) return true;
        deps.ensureWindow?.(accountId, { show: true });
        const accountsManager = deps.getAccountsManager();
        if (threadId && accountsManager) {
          void accountsManager.performThreadAction(accountId, threadId, 'open');
        }
        return true;
      }

      case 'tray.threadAction': {
        const accountId = trayAccountId(params, 'tray.threadAction');
        const threadId = params.threadId as string;
        const action = asThreadAction(params.action, TRIAGE_ACTIONS);
        // Triage, so no window is built for it: the direct write lands without one, and only a
        // write that cannot land builds a background window. `open` is a different event.
        if (accountId && threadId && action) {
          void deps.routeThreadAction?.(accountId, threadId, action as TriageAction).then(() => {
            deps.requestImmediatePoll?.(accountId);
          });
        }
        return true;
      }

      case 'tray.search':
        {
          const query = (params.query as string) ?? '';
          const accountId = trayAccountId(params, 'tray.search', false);
          // A search asks to look at something, so the window is raised — and it has to exist
          // to have a view to load the results into.
          deps.ensureWindow?.(accountId, { show: true });
          const win = deps.getMainWindow();
          if (win) {
            win.show();
            win.focus();
          }
          const accountsManager = deps.getAccountsManager();
          // One call so the account is switched and woken before the search loads:
          // a search naming no account runs where the filter already points, and that
          // account may be suspended while the window is hidden.
          if (query) {
            accountsManager?.openInAccount?.(
              accountId,
              `https://mail.google.com/mail/u/0/#search/${encodeURIComponent(query)}`,
            );
          }
        }
        return true;

      case 'tray.quit': {
        deps.quitApp?.();
        return true;
      }

      case 'tray.getMessages': {
        const accountId = trayAccountId(params, 'tray.getMessages');
        if (accountId) deps.sendMessages?.(accountId);
        return true;
      }

      // The settings live here, and the window only holds what the last push carried; the
      // answer is a `settingsShow` with the state attached.
      case 'tray.openSettings': {
        deps.openSettings?.();
        return true;
      }

      case 'tray.popoverOpened': {
        deps.requestImmediatePoll?.();
        return true;
      }

      case 'tray.refresh': {
        void deps.pollAllNow?.();
        return true;
      }

      default:
        return false;
    }
  }
}
