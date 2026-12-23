/**
 * The account-view chrome both apps share: the offline surface, subframe styles, the signed-in
 * address, the launch account and the destroyed-window guard. App specifics arrive through
 * `AccountChromeSpec`.
 */

import type { BaseWindow, WebContents, WebContentsView, WebFrameMain } from 'electron';
import { ACCOUNT_EMAIL_SCRIPT, readAccountEmail } from './account-email.js';
import { findAccountByIdOrEmail, parseAccountId, type AccountId } from './account.js';
import { redactUrl } from './logger.js';
import { offlinePageDataUrl } from './offline-page.js';
import type { AccountStore, SettingsStore } from './stores.js';
import type { UiTranslator } from './ui-strings.js';
import { viewIsAlive } from './window.js';

/** The part of a logger the chrome uses. The app passes its own so its lines keep its scope. */
export interface AccountChromeLogger {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

/** What the chrome needs from the app that owns the window and stores. */
export interface AccountChromeSpec<T extends { id: AccountId; email?: string }> {
  /** The window whose destruction makes detaching a view meaningless. */
  window: () => BaseWindow;

  /** The account list, and how a learned address is saved back to it. */
  accounts: AccountStore<T>;

  /** The settings holding `lastActiveAccountId`. */
  settings: SettingsStore;

  /** The account on screen, whose failed load a reconnect retries. */
  activeAccountId: () => AccountId | undefined;

  /** The view for an account, or undefined when it has none. */
  viewFor: (accountId: AccountId) => WebContentsView | undefined;

  /** The app's name on the offline page. */
  appName: string;

  /** What it could not reach, in the user's words: "Gmail", "Google Calendar". */
  serviceName: string;

  /** Whether the app is painting dark. */
  isDark: () => boolean;

  /** The app's string translator for the offline page. */
  translate: UiTranslator;

  /** Prefix of the signed-in URL whose page can name the account. */
  signedInUrlPrefix: string;

  /** Injects the app's stylesheet into one subframe. */
  injectSubframeCss: (frame: WebFrameMain) => Promise<void>;

  /** Called after a learned address is saved. */
  onEmailCaptured?: () => void;

  /** The app's logger. Absent means the chrome reports nothing. */
  log?: AccountChromeLogger;
}

export class AccountChrome<T extends { id: AccountId; email?: string }> {
  /** What each account's view was loading when the network failed, reloaded on reconnect. */
  private readonly failedOfflineUrls = new Map<AccountId, string>();
  /** Accounts whose address has been asked of the page, so a reload does not ask again. */
  private readonly emailCaptured = new Set<AccountId>();
  private readonly log: AccountChromeLogger;

  constructor(private readonly spec: AccountChromeSpec<T>) {
    this.log = spec.log ?? { info: () => {}, warn: () => {}, error: () => {} };
  }

  // MARK: - Window

  /** Whether the window the pool attaches to is gone, taking its contentView with it. */
  windowIsGone(): boolean {
    const mainWindow = this.spec.window();
    if (!mainWindow) return true;
    if (typeof mainWindow.isDestroyed !== 'function') return false;
    return mainWindow.isDestroyed();
  }

  // MARK: - Launch account

  /** The first view's account: a launch link, else the last active account, else the first. */
  resolveInitialAccountId(requestedFromLink?: string): {
    id: AccountId | undefined;
    source: string;
  } {
    const accounts = this.spec.accounts.list();
    if (requestedFromLink) {
      const linked = findAccountByIdOrEmail(accounts, requestedFromLink);
      if (linked) return { id: linked.id, source: 'launch link' };
      this.log.warn(
        `Cold launch named account ${requestedFromLink}, which is not configured; falling back`,
      );
    }

    const rememberedRaw = this.spec.settings.loadSettings().lastActiveAccountId;
    if (rememberedRaw) {
      const rememberedId = parseAccountId(rememberedRaw);
      const remembered = rememberedId ? accounts.find((a) => a.id === rememberedId) : undefined;
      if (remembered) return { id: remembered.id, source: 'last active' };
      this.log.warn('Last active account is not configured or valid; clearing it');
      this.spec.settings.saveSetting('lastActiveAccountId', '');
    }

    return { id: accounts[0]?.id, source: 'first account' };
  }

  // MARK: - Offline surface

  /** Remembers the failed URL and shows the app's offline page for it. */
  handleLoadFailure(accountId: AccountId, view: WebContentsView, retryUrl: string): void {
    this.failedOfflineUrls.set(accountId, retryUrl);
    view.webContents
      .loadURL(
        offlinePageDataUrl(
          {
            appName: this.spec.appName,
            serviceName: this.spec.serviceName,
            retryUrl,
            isDark: this.spec.isDark(),
          },
          this.spec.translate,
        ),
      )
      .catch(() => {});
  }

  /** Forgets a failed URL after a navigation that loaded; a `data:` navigation is the offline page itself. */
  clearFailedUrl(accountId: AccountId, url: string): void {
    if (url.startsWith('data:')) return;
    this.failedOfflineUrls.delete(accountId);
  }

  /**
   * Reloads the active account's failed URL when the network returns. An off-screen account
   * reloads when it is next switched to.
   */
  handleNetworkStatusChange(isOnline: boolean): void {
    if (!isOnline) return;
    const accountId = this.spec.activeAccountId();
    if (!accountId) return;
    const failedUrl = this.failedOfflineUrls.get(accountId);
    if (!failedUrl) return;

    const view = this.spec.viewFor(accountId);
    if (!viewIsAlive(view)) return;

    this.log.info(`Back online; reloading ${redactUrl(failedUrl)}`);
    this.failedOfflineUrls.delete(accountId);
    view.webContents
      .loadURL(failedUrl)
      .catch((err) => this.log.error('The reload after coming back online failed:', err));
  }

  // MARK: - Subframe styles

  /** Re-applies the stylesheet to every subframe; a frame's failed injection is swallowed. */
  injectAllSubframes(view: WebContentsView): void {
    const root = view.webContents.mainFrame;
    if (!root) return;
    const walk = (frame: WebFrameMain): void => {
      if (frame.isDestroyed()) return;
      for (const child of frame.frames) {
        if (child.isDestroyed()) continue;
        void this.spec.injectSubframeCss(child).catch(() => {});
        walk(child);
      }
    };
    walk(root);
  }

  // MARK: - Account email

  /** Learns and saves the signed-in address, which tells the link router which Chromium profile is the same person. */
  captureAccountEmail(accountId: AccountId, contents: WebContents): void {
    const account = this.spec.accounts.list().find((a) => a.id === accountId);
    if (!account || account.email) return;
    if (!contents.getURL().startsWith(this.spec.signedInUrlPrefix)) return;
    if (this.emailCaptured.has(accountId)) return;
    this.emailCaptured.add(accountId);

    void readAccountEmail({
      read: () => contents.executeJavaScript(ACCOUNT_EMAIL_SCRIPT, true),
      isAlive: () => !contents.isDestroyed(),
    }).then((email) => {
      if (!email) {
        // Not remembered as a failure: the page may be signed out or still loading, and the
        // next load should ask again.
        this.log.info(`No signed-in address on the page for account ${accountId}`);
        this.emailCaptured.delete(accountId);
        return;
      }
      const target = this.spec.accounts.list().find((a) => a.id === accountId);
      if (!target || target.email === email) return;
      target.email = email;
      this.spec.accounts.save(this.spec.accounts.list());
      // The address is account data, so the log carries only the id.
      this.log.info(`Recorded the signed-in address for account ${accountId}`);
      this.spec.onEmailCaptured?.();
    });
  }

  // MARK: - Removal

  /** Drops everything the chrome remembers about a removed account. */
  forgetAccount(accountId: AccountId): void {
    this.failedOfflineUrls.delete(accountId);
    this.emailCaptured.delete(accountId);
  }
}
