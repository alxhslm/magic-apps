/**
 * account-chrome.ts
 *
 * The parts of an account view that are the same in both apps: what shows when a load fails
 * for want of a network, the walk that injects a stylesheet into subframes, learning the
 * signed-in address, and resolving which account a launch opens on.
 *
 * Each app keeps what its window differs in: the stylesheet and which frames get it, the
 * offline page's app and service names, the dark-mode source, and the sign-in URL. Those
 * arrive through the spec. The state the chrome keeps is the state both apps kept in copies
 * of the same fields.
 */

import type { BaseWindow, WebContents, WebContentsView, WebFrameMain } from 'electron';
import { ACCOUNT_EMAIL_SCRIPT, readAccountEmail } from './account-email.js';
import { findAccountByIdOrEmail } from './account.js';
import { redactUrl } from './logger.js';
import { offlinePageDataUrl } from './offline-page.js';
import type { AccountStore, SettingsStore } from './stores.js';
import type { UiTranslator } from './ui-strings.js';
import { viewIsAlive } from './window.js';

/** The part of a logger the chrome uses. The app passes its own, so its lines keep that app's scope. */
export interface AccountChromeLogger {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

/**
 * What the account chrome needs from the app that owns the window and stores.
 *
 * As with `RendererPool`, every member is either a read of app state or a write into a
 * surface the app owns. Core owns the rules and the two maps; the app owns its CSS, its
 * accounts, its settings and the view lookup.
 */
export interface AccountChromeSpec<T extends { id: string; email?: string }> {
  /** The window whose destruction makes detaching a view meaningless. */
  window: () => BaseWindow;

  /** The account list, and how a learned address is saved back to it. */
  accounts: AccountStore<T>;

  /** The settings holding `lastActiveAccountId`. */
  settings: SettingsStore;

  /** The account on screen, whose failed load a reconnect retries. */
  activeAccountId: () => string;

  /** The view for an account, or undefined when it has none. */
  viewFor: (accountId: string) => WebContentsView | undefined;

  /** The app's own name, so the offline page says what cannot reach what. */
  appName: string;

  /** What the app was trying to reach, in the user's words: "Gmail", "Google Calendar". */
  serviceName: string;

  /** Whether the app is painting dark, for the offline page's colours. */
  isDark: () => boolean;

  /** The app's string translator for the offline page. */
  translate: UiTranslator;

  /** The prefix of a URL that is the signed-in page able to name the account. */
  signedInUrlPrefix: string;

  /** Injects the app's stylesheet into one subframe. */
  injectSubframeCss: (frame: WebFrameMain) => Promise<void>;

  /** Called after a learned address is written to the account store. */
  onEmailCaptured?: () => void;

  /** The app's logger. Absent means the chrome reports nothing. */
  log?: AccountChromeLogger;
}

export class AccountChrome<T extends { id: string; email?: string }> {
  /**
   * What each account's view was trying to load when the network took it out.
   *
   * Kept so reconnecting returns to the page the user was on rather than to the root; a
   * link followed from a banner, or a month paged to, would otherwise be lost to a dropped
   * connection.
   */
  private readonly failedOfflineUrls = new Map<string, string>();
  /** Accounts whose address has been asked of the page, so a reload does not ask again. */
  private readonly emailCaptured = new Set<string>();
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

  /**
   * The account the first view should be built for.
   *
   * A cold-launch link wins, because it names what the user asked to see. Without one the
   * last active account is restored, which is what a normal relaunch should do. A request
   * naming an account that no longer exists falls through to the first account, because
   * the account list is authoritative.
   */
  resolveInitialAccountId(requestedFromLink?: string): { id: string; source: string } {
    const accounts = this.spec.accounts.list();
    if (requestedFromLink) {
      const linked = findAccountByIdOrEmail(accounts, requestedFromLink);
      if (linked) return { id: linked.id, source: 'launch link' };
      this.log.warn(
        `Cold launch named account ${requestedFromLink}, which is not configured; falling back`,
      );
    }

    const rememberedId = this.spec.settings.loadSettings().lastActiveAccountId;
    if (rememberedId) {
      const remembered = accounts.find((a) => a.id === rememberedId);
      if (remembered) return { id: remembered.id, source: 'last active' };
      // The saved last active account is no longer configured; sweep it from settings.
      this.log.warn(`Last active account ${rememberedId} is not configured; clearing it`);
      this.spec.settings.saveSetting('lastActiveAccountId', '');
    }

    return { id: accounts[0]?.id ?? '', source: 'first account' };
  }

  // MARK: - Offline surface

  /**
   * Remembers the URL that failed and replaces Chromium's error page with the app's own.
   *
   * The page retries the URL that actually failed rather than reloading itself, and the
   * remembered URL is what the reconnect path reloads.
   */
  handleLoadFailure(accountId: string, view: WebContentsView, retryUrl: string): void {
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

  /**
   * Forgets a failed URL once the page has navigated somewhere that loaded.
   *
   * A `data:` navigation is the offline page itself, so it must not clear the URL it
   * exists to retry.
   */
  clearFailedUrl(accountId: string, url: string): void {
    if (url.startsWith('data:')) return;
    this.failedOfflineUrls.delete(accountId);
  }

  /**
   * Reloads what the network took out, once it is back.
   *
   * The active account only. A suspended account has no view to reload, and one that is
   * merely off screen reloads when it is next switched to, which is soon enough and costs
   * nothing while the user is not looking at it.
   */
  handleNetworkStatusChange(isOnline: boolean): void {
    if (!isOnline) return;
    const accountId = this.spec.activeAccountId();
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

  /**
   * Re-applies the companion stylesheet to every subframe of the view.
   *
   * Each frame's injection is independent: a failure in one is swallowed and the walk
   * carries on, because a frame can navigate away between the event and the call.
   */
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

  /**
   * Learns and stores the address the account is signed in as.
   *
   * An account record holds a name, colour and partition, which cannot tell the link router
   * which Chromium profile is the same person. The page can, so it is asked once it settles.
   */
  captureAccountEmail(accountId: string, contents: WebContents): void {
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
        // A page that never showed one may be signed out, or may need a reload. Either way
        // the next load is the next chance, so it is not remembered as a failure. Said out
        // loud because the alternative is an account that silently never matches a profile.
        this.log.info(`No signed-in address on the page for account ${accountId}`);
        this.emailCaptured.delete(accountId);
        return;
      }
      const target = this.spec.accounts.list().find((a) => a.id === accountId);
      if (!target || target.email === email) return;
      target.email = email;
      this.spec.accounts.save(this.spec.accounts.list());
      // The address itself stays out of the log: it is account data, and the id is enough
      // to follow what happened.
      this.log.info(`Recorded the signed-in address for account ${accountId}`);
      this.spec.onEmailCaptured?.();
    });
  }

  // MARK: - Removal

  /** Drops everything the chrome remembers about an account that has been removed. */
  forgetAccount(accountId: string): void {
    this.failedOfflineUrls.delete(accountId);
    this.emailCaptured.delete(accountId);
  }
}
