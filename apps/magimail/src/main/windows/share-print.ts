import * as fs from 'node:fs';
import { clipboard, dialog, BrowserWindow, type BaseWindow, type WebContentsView } from 'electron';
import {
  type AccountConfig,
  type AccountId,
  DOM_DRIVE_PREAMBLE,
  googleGmailConversationLink,
  magimailThreadLink,
  viewIsAlive,
} from '@magic-apps/core';
import { extractThreadIdFromUrl, isThreadReference, isThreadUrl } from '../../lib/thread-url.js';
import { uiString } from '../../lib/strings.js';
import { exportPdfFileName } from '../../lib/export-file-name.js';
import {
  createShareTempDir,
  removeShareTempDir,
  writeIntoShareTempDir,
} from '../platform/share-staging.js';
import { showNativeSharingPicker } from '../native/native-toolbar.js';

/**
 * Everything the print, PDF and share paths need the window to tell them.
 *
 * The controller keeps no window state of its own: the account that is on
 * screen, the view it belongs to and the non-thread history all live in the
 * `AccountsManager`, so this port is how the print and share actions reach
 * them without the manager learning how authentic print or a share sheet works.
 * `resolveActionAccount` narrows an action's named account the way every other
 * thread action does.
 */
export interface SharePrintPort {
  /** The view on screen, or undefined when none is attached. */
  activeView: () => WebContentsView | undefined;
  /** The account the active view belongs to. */
  activeAccount: () => AccountConfig | undefined;
  /** Every configured account, so a print window can be built on the named partition. */
  accounts: () => readonly AccountConfig[];
  /** The window the print and share sheets anchor to. */
  mainWindow: () => BaseWindow;
  /** The preload script every view the manager creates runs. */
  preloadPath: () => string;
  /** The view for a named account, or undefined when it is not built. */
  viewForAccount: (accountId: AccountId) => WebContentsView | undefined;
  /** Resolves an action's named account, falling back to the one on screen. */
  resolveActionAccount: (accountId?: AccountId) => AccountId | undefined;
}

/**
 * The outbound share, print and PDF paths for the open thread.
 *
 * All the thread-to-document work lives here rather than in the window manager:
 * a thread is printed or shared through its authentic `view=pt` page, exported
 * through `printToPDF`, and shared as one of three link forms. Each path checks
 * the thread is actually open first, because a menu item is always enabled when
 * a message is selected and the selection can move on before the action lands.
 */
export class SharePrintController {
  private readonly port: SharePrintPort;

  constructor(port: SharePrintPort) {
    this.port = port;
  }

  /** Whether the active view is showing a thread, which every action here gates on. */
  public isThreadOpen(url?: string): boolean {
    if (url) return isThreadUrl(url);
    const view = this.port.activeView();
    if (!viewIsAlive(view)) return false;
    return isThreadUrl(view.webContents.getURL());
  }

  /**
   * The link a share offers for the open thread: `googlegmail://conversation/?conversationID=…`,
   * which opens on a phone and here.
   *
   * The form needs the thread as a number, and Gmail's hash carries a legacy hex id or an opaque
   * `FMfcgz…` depending on the route. The page's heading has the canonical reference, so that is
   * asked first and the URL is the fallback. A thread whose id cannot become one falls back to the
   * https permalink.
   */
  public async getShareableThreadLink(): Promise<string | null> {
    const view = this.port.activeView();
    if (!viewIsAlive(view)) return null;

    const web = this.webThreadLinkFrom(view);
    if (!web) return null;

    const ref = await this.sharedThreadRef(view, web);
    const shared = ref ? googleGmailConversationLink(ref, this.port.activeAccount()?.email) : null;
    return shared ?? web;
  }

  /**
   * The same thread on `magimail://`, which is the local and automation form.
   *
   * Not a share: this one is for the person at this Mac, pasting it into a Shortcut, Raycast
   * or a terminal. It is the only way to obtain the form at all, since a `magimail://` link
   * carries the thread alone and nothing on screen shows it.
   *
   * Placed here rather than beside the shared link because it has the same problem: the
   * thread's id has to be read from the page, and the page is the async part.
   */
  public async getThreadAppLink(): Promise<string | null> {
    const view = this.port.activeView();
    if (!viewIsAlive(view)) return null;

    const web = this.webThreadLinkFrom(view);
    if (!web) return null;

    const ref = await this.sharedThreadRef(view, web);
    return ref ? magimailThreadLink(ref, this.port.activeAccount()?.email) : null;
  }

  /**
   * The thread reference both outbound forms describe.
   *
   * The page is preferred because its heading carries the canonical `thread-f:<decimal>`
   * for every thread, while the hash keeps whichever spelling the route that opened it
   * used. A legacy hex id converts to the number the shared form needs; an opaque
   * `FMfcgz…` id does not, so without the page read those threads could only be shared as
   * https. `thread-url.ts` reads the URL, and both forms go through here so they cannot
   * name different threads.
   */
  private async sharedThreadRef(view: WebContentsView, viewUrl: string): Promise<string | null> {
    const fromPage = await this.threadPermRef(view);
    const fromUrl = extractThreadIdFromUrl(viewUrl);
    // The page is preferred, but only when its reference is one the shared form can use: a
    // page reading `thread-a:r-…` names no number, and the URL's id may still carry one.
    if (fromPage && googleGmailConversationLink(fromPage)) return fromPage;
    return fromUrl ?? fromPage;
  }

  /**
   * The same thread as an https permalink, for a recipient with neither app installed.
   *
   * The address the view is showing, which Gmail resolves for every thread however its id
   * is spelled.
   */
  public getWebThreadLink(): string | null {
    const view = this.port.activeView();
    if (!viewIsAlive(view)) return null;
    return this.webThreadLinkFrom(view);
  }

  /** The https permalink for a view's current page, or null when it is not showing a thread. */
  private webThreadLinkFrom(view: WebContentsView): string | null {
    const currentUrl = view.webContents.getURL();
    return isThreadUrl(currentUrl) ? currentUrl : null;
  }

  /**
   * The canonical `thread-f:<decimal>` reference the open thread's heading carries.
   *
   * Read from the page rather than the URL because Gmail draws the permalink heading for
   * every thread, while the hash keeps whichever id form the route that opened it used.
   * The legacy attribute is the fallback for a page that has not drawn the permalink
   * heading yet, and is a hex id this returns as it stands for the caller to convert.
   *
   * Returns null rather than throwing when the page cannot be asked, which is the case for
   * a view mid-teardown; the caller then falls back to the URL.
   */
  private async threadPermRef(view: WebContentsView): Promise<string | null> {
    try {
      const ref = await view.webContents.executeJavaScript(`
        ${DOM_DRIVE_PREAMBLE}
        (() => {
          const heading = document.querySelector('h2[data-thread-perm-id]');
          const perm = heading && heading.getAttribute('data-thread-perm-id');
          if (perm && perm.trim()) return perm.trim();
          const legacy = document.querySelector('[data-legacy-thread-id]');
          const hex = legacy && legacy.getAttribute('data-legacy-thread-id');
          return hex && hex.trim() ? hex.trim() : null;
        })()
      `);
      return typeof ref === 'string' && ref.trim() ? ref.trim() : null;
    } catch {
      return null;
    }
  }

  public async getThreadSubject(accountId?: AccountId): Promise<string> {
    const target = accountId ?? this.port.activeAccount()?.id;
    const view = target ? this.port.viewForAccount(target) : undefined;
    if (!viewIsAlive(view)) return 'Email';

    try {
      const title = await view.webContents.executeJavaScript(`
        ${DOM_DRIVE_PREAMBLE}
        (() => {
          // Ordered, not comma-joined: document order would let the legacy fallback
          // win over the permanent id it is only a fallback for. The minified class
          // that used to be matched on is deliberately gone — the document title,
          // which carries the subject, remains below for a thread that renders
          // neither attribute.
          const subjectEl = resolveOrdered([
            'h2[data-thread-perm-id]',
            '[data-legacy-thread-id] h2',
          ]);
          if (subjectEl && subjectEl.textContent && subjectEl.textContent.trim()) {
            return subjectEl.textContent.trim();
          }
          const docTitle = document.title || '';
          const cleaned = docTitle
            .replace(/\\s*-\\s*[^\\s@]+@[^\\s@]+\\s*-\\s*Gmail$/i, '')
            .replace(/\\s*-\\s*Gmail$/i, '')
            .trim();
          return cleaned || 'Email';
        })()
      `);
      return title || 'Email';
    } catch {
      return 'Email';
    }
  }

  public showNoEmailSelectedDialog(): void {
    dialog.showMessageBox(this.port.mainWindow() as unknown as BrowserWindow, {
      type: 'info',
      title: uiString('dialog.noEmailSelected.title'),
      message: uiString('dialog.noEmailSelected.message'),
      detail: uiString('dialog.noEmailSelected.detail'),
      buttons: [uiString('dialog.ok')],
    });
  }

  public async getAuthenticPrintUrl(accountId?: AccountId): Promise<string | null> {
    const targetAccountId = this.port.resolveActionAccount(accountId);
    if (!targetAccountId) return null;
    const view = this.port.viewForAccount(targetAccountId);
    if (!viewIsAlive(view)) return null;

    const currentUrl = view.webContents.getURL();
    if (!isThreadUrl(currentUrl)) return null;

    // Every account in Magimail runs in its own isolated persist: partition sandbox,
    // where its single authenticated session is always user index 0 (/u/0/).
    const uIndex = '0';

    // 1. Resolve authentic thread identifier from the live DOM (e.g. "Print all" link or perm ID)
    try {
      const domAffordance = await view.webContents.executeJavaScript(`
        (() => {
          // Check for "Print all" link or button in the thread DOM
          const printLinks = Array.from(
            document.querySelectorAll('a[href*="view=pt"], [data-href*="view=pt"]'),
          );
          for (const el of printLinks) {
            const href = el.getAttribute('href') || el.getAttribute('data-href') || '';
            if (href) {
              try {
                const parsed = new URL(href, window.location.origin);
                const permthid = parsed.searchParams.get('permthid');
                if (permthid) return { permthid };
                const th = parsed.searchParams.get('th');
                if (th) return { th };
                if (parsed.searchParams.get('view') === 'pt') {
                  return { rawUrl: parsed.href };
                }
              } catch {}
            }
          }

          // Check for thread perm ID attribute (e.g. h2[data-thread-perm-id])
          const permIdEl = document.querySelector('[data-thread-perm-id]');
          if (permIdEl) {
            const permId = permIdEl.getAttribute('data-thread-perm-id');
            if (permId && permId.trim()) return { permthid: permId.trim() };
          }

          // Check for legacy thread ID attribute (e.g. [data-legacy-thread-id])
          const legacyEl = document.querySelector('[data-legacy-thread-id]');
          if (legacyEl) {
            const legacyId = legacyEl.getAttribute('data-legacy-thread-id');
            if (legacyId && legacyId.trim()) return { th: legacyId.trim() };
          }

          return null;
        })()
      `);

      if (domAffordance) {
        if (domAffordance.permthid) {
          return `https://mail.google.com/mail/u/${uIndex}/?view=pt&search=all&permthid=${encodeURIComponent(domAffordance.permthid)}`;
        }
        if (domAffordance.th) {
          return `https://mail.google.com/mail/u/${uIndex}/?view=pt&search=all&th=${encodeURIComponent(domAffordance.th)}`;
        }
        if (domAffordance.rawUrl) {
          return domAffordance.rawUrl.replace(/\/u\/\d+\//, `/u/${uIndex}/`);
        }
      }
    } catch {
      // DOM execution may fail or be unavailable; fall back to URL analysis
    }

    // 2. Fall back to URL query parameters or hash if DOM inspection did not yield an identifier
    try {
      const urlObj = new URL(currentUrl);
      if (urlObj.searchParams.has('permthid')) {
        return `https://mail.google.com/mail/u/${uIndex}/?view=pt&search=all&permthid=${encodeURIComponent(urlObj.searchParams.get('permthid')!)}`;
      }
      if (urlObj.searchParams.has('th')) {
        return `https://mail.google.com/mail/u/${uIndex}/?view=pt&search=all&th=${encodeURIComponent(urlObj.searchParams.get('th')!)}`;
      }

      const hash = urlObj.hash;
      const cleanHash = hash.replace(/^#/, '').split('?')[0];
      const parts = cleanHash.split('/');
      const lastPart = parts[parts.length - 1];

      // A permalink reference goes back into the print link as `permthid`, which is the
      // form Gmail's own print affordance carries. Only the legacy hex id can be a `th=`.
      if (isThreadReference(cleanHash)) {
        return `https://mail.google.com/mail/u/${uIndex}/?view=pt&search=all&permthid=${encodeURIComponent(cleanHash)}`;
      }
      if (isThreadReference(lastPart)) {
        return `https://mail.google.com/mail/u/${uIndex}/?view=pt&search=all&permthid=${encodeURIComponent(lastPart)}`;
      }

      // Legacy hex thread ID in route format: #inbox/1800000000000001, #all/1800000000000001
      // Only hex IDs (>=12 hex characters) can be used as th=. Modern FMfcgz... conversation IDs
      // require permthid from the DOM and will cause "conversation deleted" if passed to th=.
      if (lastPart && /^[0-9a-fA-F]{12,}$/.test(lastPart)) {
        return `https://mail.google.com/mail/u/${uIndex}/?view=pt&search=all&th=${encodeURIComponent(lastPart)}`;
      }
    } catch {
      // Ignore
    }

    return null;
  }

  public async createPrintWindow(
    printUrl: string,
    accountId?: AccountId,
  ): Promise<BrowserWindow | null> {
    const targetAccountId = this.port.resolveActionAccount(accountId);
    if (!targetAccountId) return null;
    const account = this.port.accounts().find((a) => a.id === targetAccountId);
    if (!account) return null;

    const printWin = new BrowserWindow({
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

    try {
      await printWin.loadURL(printUrl);

      // Wait for page load and idle signal rather than a blind arbitrary timeout
      await printWin.webContents.executeJavaScript(`
        new Promise((resolve) => {
          const onIdle = () => {
            if (window.requestIdleCallback) {
              window.requestIdleCallback(() => resolve(true), { timeout: 1000 });
            } else {
              setTimeout(() => resolve(true), 100);
            }
          };

          if (document.readyState === 'complete') {
            onIdle();
          } else {
            window.addEventListener('load', () => onIdle(), { once: true });
            setTimeout(() => resolve(true), 1500);
          }
        });
      `);

      // Validate that the print view landed on authentic thread content
      const loadedUrl = printWin.webContents.getURL();
      if (
        loadedUrl.includes('accounts.google.com') ||
        loadedUrl.includes('ServiceLogin') ||
        loadedUrl.includes('InteractiveLogin') ||
        loadedUrl.includes('signin')
      ) {
        printWin.destroy();
        return null;
      }

      const title =
        typeof printWin.webContents.getTitle === 'function' ? printWin.webContents.getTitle() : '';
      if (
        /conversation deleted|conversation has been deleted|sign in|google accounts|error/i.test(
          title,
        )
      ) {
        printWin.destroy();
        return null;
      }

      const isInvalid = await printWin.webContents.executeJavaScript(`
        (() => {
          const title = document.title || '';
          if (/conversation deleted|conversation has been deleted/i.test(title)) {
            return true;
          }
          const text = document.body ? (document.body.innerText || document.body.textContent || '') : '';
          if (/the conversation (?:requested )?has been deleted/i.test(text)) {
            return true;
          }
          if (document.querySelector('form[action*="ServiceLogin"], input[type="password"]')) {
            return true;
          }
          return false;
        })()
      `);

      if (isInvalid) {
        printWin.destroy();
        return null;
      }

      return printWin;
    } catch {
      printWin.destroy();
      return null;
    }
  }

  public async printUrl(url: string, accountId?: AccountId): Promise<boolean> {
    const printWin = await this.createPrintWindow(url, accountId);
    if (printWin) {
      printWin.webContents.print({ silent: false, printBackground: true }, () => {
        printWin.destroy();
      });
      return true;
    }
    return false;
  }

  public async printActiveView(): Promise<void> {
    const view = this.port.activeView();
    if (!viewIsAlive(view)) {
      this.showNoEmailSelectedDialog();
      return;
    }

    const isOpen = this.isThreadOpen();
    if (!isOpen) {
      this.showNoEmailSelectedDialog();
      return;
    }

    const printUrl = await this.getAuthenticPrintUrl();
    if (printUrl) {
      const printed = await this.printUrl(printUrl);
      if (printed) return;
    }

    view.webContents.print({ silent: false, printBackground: true }, () => {});
  }

  public async exportActiveThreadToPdf(): Promise<void> {
    const view = this.port.activeView();
    if (!viewIsAlive(view)) {
      this.showNoEmailSelectedDialog();
      return;
    }

    const isOpen = this.isThreadOpen();
    if (!isOpen) {
      this.showNoEmailSelectedDialog();
      return;
    }

    const subject = await this.getThreadSubject();
    const sanitized = exportPdfFileName(subject);

    const { canceled, filePath } = await dialog.showSaveDialog(
      this.port.mainWindow() as unknown as BrowserWindow,
      {
        title: uiString('dialog.exportPdf.title'),
        defaultPath: `${sanitized}.pdf`,
        filters: [{ name: uiString('dialog.exportPdf.filterName'), extensions: ['pdf'] }],
      },
    );
    if (canceled || !filePath) return;

    const printUrl = await this.getAuthenticPrintUrl();
    if (printUrl) {
      const printWin = await this.createPrintWindow(printUrl);
      if (printWin) {
        try {
          const pdfBuffer = await printWin.webContents.printToPDF({ printBackground: true });
          await fs.promises.writeFile(filePath, pdfBuffer);
          return;
        } finally {
          printWin.destroy();
        }
      }
    }

    const pdfBuffer = await view.webContents.printToPDF({ printBackground: true });
    await fs.promises.writeFile(filePath, pdfBuffer);
  }

  public async shareActiveThreadAsPdf(): Promise<void> {
    const view = this.port.activeView();
    if (!viewIsAlive(view)) {
      this.showNoEmailSelectedDialog();
      return;
    }

    const isOpen = this.isThreadOpen();
    if (!isOpen) {
      this.showNoEmailSelectedDialog();
      return;
    }

    const subject = await this.getThreadSubject();
    const sanitized = exportPdfFileName(subject);

    let pdfBuffer: Buffer;
    const printUrl = await this.getAuthenticPrintUrl();
    if (printUrl) {
      const printWin = await this.createPrintWindow(printUrl);
      if (printWin) {
        try {
          pdfBuffer = await printWin.webContents.printToPDF({ printBackground: true });
        } finally {
          printWin.destroy();
        }
      } else {
        pdfBuffer = await view.webContents.printToPDF({ printBackground: true });
      }
    } else {
      pdfBuffer = await view.webContents.printToPDF({ printBackground: true });
    }

    // Removed once the sharing service has finished reading it. Deleting any sooner
    // would pull the file out from under a service still uploading it.
    const tempDir = createShareTempDir();
    const tempFilePath = await writeIntoShareTempDir(tempDir, `${sanitized}.pdf`, pdfBuffer);
    showNativeSharingPicker(this.port.mainWindow(), [tempFilePath], () =>
      removeShareTempDir(tempDir),
    );
  }

  public async shareActiveThreadLink(): Promise<void> {
    const view = this.port.activeView();
    if (!viewIsAlive(view)) {
      this.showNoEmailSelectedDialog();
      return;
    }

    const isOpen = this.isThreadOpen();
    if (!isOpen) {
      this.showNoEmailSelectedDialog();
      return;
    }

    const url = (await this.getShareableThreadLink()) || view.webContents.getURL();
    showNativeSharingPicker(this.port.mainWindow(), [url]);
  }

  public async copyActiveThreadLink(): Promise<void> {
    const view = this.port.activeView();
    if (!viewIsAlive(view)) {
      this.showNoEmailSelectedDialog();
      return;
    }

    const isOpen = this.isThreadOpen();
    if (!isOpen) {
      this.showNoEmailSelectedDialog();
      return;
    }

    const url = (await this.getShareableThreadLink()) || view.webContents.getURL();
    clipboard.writeText(url);
  }

  /** Puts the `magimail://` link on the clipboard, for a shortcut, a script or a bookmark. */
  public async copyActiveThreadAppLink(): Promise<void> {
    const link = await this.getThreadAppLink();
    if (!link) {
      this.showNoEmailSelectedDialog();
      return;
    }
    clipboard.writeText(link);
  }

  /** Puts the thread's https address on the clipboard, for a recipient without the app. */
  public copyActiveThreadWebLink(): void {
    const url = this.getWebThreadLink();
    if (!url) {
      this.showNoEmailSelectedDialog();
      return;
    }
    clipboard.writeText(url);
  }
}
