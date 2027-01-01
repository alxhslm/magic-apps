import { session, WebContentsView } from 'electron';
import { configureGoogleSession } from './session.js';
import { viewIsAlive } from './window.js';

/**
 * What an account view shell needs that the app owns.
 *
 * The shell itself is identical in both apps: the partition the account's
 * cookies and storage live on, and the preload script the account's page
 * bundles. Everything else about a view (its URL, bounds and the DOM it
 * wires) is app-specific and built on top of this.
 */
export interface AccountViewOptions {
  partition: string;
  preload: string;
}

/**
 * Builds the account `WebContentsView` shell both apps host, configured
 * identically.
 *
 * The account's partition must already carry the app's browser identity
 * before any request reaches Google, so the session is configured here as
 * part of building the view that uses it.
 */
export function createAccountView(options: AccountViewOptions): WebContentsView {
  configureGoogleSession(session.fromPartition(options.partition));

  const view = new WebContentsView({
    webPreferences: {
      preload: options.preload,
      partition: options.partition,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: true,
      // `backgroundThrottling` stays at its default. Disabling it stops
      // Electron's hidden-view patch from reaching `DelegatedFrameHost::WasShown`,
      // so a view shown after a spell with nothing attached can produce no frame.
      // The mailbox-change hints a detached view used to keep warm only ever
      // accelerated the badge for the mailbox on screen, and the mailbox poller,
      // which owns the count outright, keeps running against the partition session
      // regardless of whether a renderer exists.
    },
  });
  view.setBackgroundColor('#00000000');

  return view;
}

/** The part of a logger the stylesheet tracker uses. */
export interface InjectedCssLogger {
  warn: (...args: unknown[]) => void;
}

/**
 * Tracks the `insertCSS` key that styles an account view, so re-injecting
 * replaces the sheet rather than stacking a second copy whose `!important`
 * rules would win, and a released view's sheet goes with it.
 *
 * Both apps inject the same way and differ only in the CSS itself, which is
 * built per app and passed in. The key is held in a `WeakMap` keyed by the
 * view, so the entry is reclaimed with the view's `WebContents` even if no
 * one ever calls `dispose`.
 */
export class InjectedCss {
  private readonly keys = new WeakMap<WebContentsView, string>();
  private readonly log: InjectedCssLogger;

  constructor(options: { log?: InjectedCssLogger } = {}) {
    this.log = options.log ?? { warn: () => {} };
  }

  /**
   * Styles an account view at navigation commit, replacing any sheet already
   * there. The previous sheet is removed first so a repeated inject does not
   * stack a second style block.
   */
  public async inject(view: WebContentsView, css: string): Promise<void> {
    if (!viewIsAlive(view)) return;

    const previous = this.keys.get(view);
    if (previous) {
      void view.webContents.removeInsertedCSS(previous).catch(() => {});
    }

    // Logged here rather than at the call sites, which all discard the result.
    // A failed inject is the most visible defect the app has — light pages in
    // dark mode, or the sidebar and ads back — and previously produced no line.
    try {
      const key = await view.webContents.insertCSS(css, { cssOrigin: 'user' });
      this.keys.set(view, key);
    } catch (err) {
      this.log.warn('Could not inject the account stylesheet; the page may render unstyled:', err);
    }
  }

  /** Drops what styles an account view, called from `onRelease`. */
  public dispose(view: WebContentsView): void {
    this.keys.delete(view);
  }
}
