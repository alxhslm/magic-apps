import { type BaseWindow, BrowserWindow } from 'electron';
import {
  type AccountConfig,
  type AccountId,
  DOM_DRIVE_PREAMBLE,
  findAccountByIdOrEmail,
} from '@magic-apps/core';
import { createLogger, redactUrl } from '@magic-apps/core/logger';
import {
  extractThreadIdFromUrl,
  RESOLVER_THREAD_ID_PROBE,
  THREAD_ID_PRELUDE,
} from '../../lib/thread-url.js';

const log = createLogger('Accounts');

/** What an `open` thread action the resolver can ask the window to perform. */
type OpenThreadAction = (accountId: AccountId, messageId: string) => Promise<boolean>;

/**
 * Everything resolving a Google Calendar event source link needs from the window.
 *
 * The resolver owns a temporary window of its own, so the port needs only the
 * window to raise, the preload script to run in the resolver's partition and the
 * way to open the thread it unearths. The account list and the currently active
 * account live in the `AccountsManager`.
 */
export interface CalendarSourcePort {
  /** The main window, raised when a resolution begins so the result is visible. */
  mainWindow: () => BaseWindow;
  /** The preload script new views run in. */
  preloadPath: () => string;
  /** Every configured account, so the resolver window runs in the link's partition. */
  accounts: () => AccountConfig[];
  /** The account on screen, which a link that names none falls back to. */
  activeAccountId: () => AccountId | undefined;
  /** Opens the thread on the named account, routing the main window to `#inbox/<id>`. */
  performThreadAction: OpenThreadAction;
}

/**
 * Resolves a Google Calendar source link (`extsrc=cal&plid=...`) to its originating Gmail
 * thread and opens it natively in the main window.
 *
 * Calendar events created automatically from Gmail (flights, reservations, deliveries) embed
 * a link back to Gmail using Google's server-side `plid` token. Loading this directly in a browser
 * opens a stripped-down standalone webview without Gmail chrome.
 *
 * Here, we load the link in a background window scoped to the target account's session partition,
 * extract the real thread identifier from the loaded page's DOM or URL, close the temporary window,
 * and route the main window directly to `#inbox/<threadId>` via `performThreadAction`.
 *
 * If resolution fails or times out, the resolver window is cleanly destroyed without opening
 * extraneous windows or altering navigation state.
 */
export class CalendarSourceResolver {
  private readonly port: CalendarSourcePort;

  constructor(port: CalendarSourcePort) {
    this.port = port;
  }

  /**
   * The account a link naming one resolves to.
   *
   * A named id or address that matches no configured account resolves to nothing rather than
   * the active account: falling back would open the thread in an account the link never named.
   * A link that named no account at all still uses the one on screen.
   */
  private resolveActionAccount(targetAccountId?: AccountId): AccountId | undefined {
    if (!targetAccountId) return this.port.activeAccountId();
    const account = findAccountByIdOrEmail(this.port.accounts(), targetAccountId);
    if (!account) {
      log.warn(`Named account ${targetAccountId} is not configured; action dropped`);
      return undefined;
    }
    return account.id;
  }

  public async resolve(accountId: AccountId | undefined, sourceUrl: string): Promise<boolean> {
    const targetAccountId = this.resolveActionAccount(accountId);
    if (!targetAccountId) return false;
    const account = this.port.accounts().find((a) => a.id === targetAccountId);
    if (!account) return false;
    const target = account.id;

    log.info(`Resolving calendar event source for ${target}:`, redactUrl(sourceUrl));

    if (this.port.mainWindow()) {
      const mainWindow = this.port.mainWindow();
      if (typeof mainWindow.isMinimized === 'function' && mainWindow.isMinimized()) {
        mainWindow.restore();
      }
      if (typeof mainWindow.show === 'function') {
        mainWindow.show();
      }
      if (typeof mainWindow.focus === 'function') {
        mainWindow.focus();
      }
    }

    const immediateId = extractThreadIdFromUrl(sourceUrl);
    if (immediateId) {
      log.info(`Immediate thread ID ${immediateId} extracted from URL for ${target}`);
      return await this.port.performThreadAction(target, immediateId);
    }

    let resolverWin: BrowserWindow | null = null;
    let resolved = false;
    let cleanupTimer: NodeJS.Timeout | null = null;
    const deadline = Date.now() + 5000;

    const cleanup = () => {
      if (cleanupTimer) {
        clearTimeout(cleanupTimer);
        cleanupTimer = null;
      }
      if (resolverWin) {
        if (typeof resolverWin.isDestroyed !== 'function' || !resolverWin.isDestroyed()) {
          try {
            resolverWin.destroy();
          } catch {
            // Ignore destruction error
          }
        }
        resolverWin = null;
      }
    };

    const extractThreadIdProbe = RESOLVER_THREAD_ID_PROBE;

    const extractThreadIdFromPage = async (waitForDom = false): Promise<string | null> => {
      if (!resolverWin) return null;
      if (typeof resolverWin.isDestroyed === 'function' && resolverWin.isDestroyed()) return null;
      try {
        const liveUrl =
          typeof resolverWin.webContents?.getURL === 'function'
            ? resolverWin.webContents.getURL()
            : '';
        const urlId = extractThreadIdFromUrl(liveUrl);
        if (urlId) return urlId;

        if (typeof resolverWin.webContents?.executeJavaScript === 'function') {
          const script = waitForDom
            ? `${DOM_DRIVE_PREAMBLE}
               ${THREAD_ID_PRELUDE}
               (async () => await waitUntil(${extractThreadIdProbe}, {
                 quietMs: 0,
                 timeoutMs: ${Math.max(100, deadline - Date.now())},
                 label: 'cal-source',
               }))()`
            : `${THREAD_ID_PRELUDE}
               ${extractThreadIdProbe}()`;
          const domId = await resolverWin.webContents.executeJavaScript(script);

          if (domId && typeof domId === 'string' && domId.trim().length >= 10) {
            return domId.trim();
          }
        }
      } catch {
        // executeJavaScript may fail during navigations or page unloads
      }
      return null;
    };

    const tryResolve = async (waitForDom = false) => {
      if (resolved) return;
      const threadId = await extractThreadIdFromPage(waitForDom);
      if (threadId && !resolved) {
        resolved = true;
        cleanup();
        log.info(`Resolved calendar event source to thread ${threadId} for ${target}`);
        await this.port.performThreadAction(target, threadId);
      }
    };

    try {
      resolverWin = new BrowserWindow({
        show: false,
        width: 1024,
        height: 768,
        webPreferences: {
          preload: this.port.preloadPath(),
          partition: account.partition,
          contextIsolation: false,
          nodeIntegration: false,
          sandbox: false,
        },
      });

      if (resolverWin.webContents && typeof resolverWin.webContents.on === 'function') {
        resolverWin.webContents.on('did-navigate', () => {
          void tryResolve();
        });
        resolverWin.webContents.on('did-navigate-in-page', () => {
          void tryResolve();
        });
        resolverWin.webContents.on('did-finish-load', () => {
          void tryResolve(true);
        });
      }

      cleanupTimer = setTimeout(() => {
        if (!resolved) {
          resolved = true;
          cleanup();
          log.warn(
            `Could not resolve thread ID for calendar event source ${redactUrl(sourceUrl)} on ${target}`,
          );
        }
      }, 5000);
      cleanupTimer.unref?.();

      if (typeof resolverWin.loadURL === 'function') {
        await resolverWin.loadURL(sourceUrl);
      } else if (typeof resolverWin.webContents?.loadURL === 'function') {
        await resolverWin.webContents.loadURL(sourceUrl);
      }
      return true;
    } catch (err) {
      if (resolved) return true;
      log.warn(`Failed to initialize resolver window for ${redactUrl(sourceUrl)}:`, err);
      cleanup();
      return false;
    }
  }
}
