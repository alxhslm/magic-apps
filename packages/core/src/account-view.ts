import { session, WebContentsView } from 'electron';
import { configureGoogleSession } from './session.js';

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
 * The part of an account view's `WebContents` the stylesheet tracker touches.
 *
 * Kept to these three members so a test can drive the tracker with a fake
 * instead of a real view: an `insertCSS` key is the whole state it keeps.
 */
export interface StylableWebContents {
  isDestroyed: () => boolean;
  insertCSS: (css: string, options: { cssOrigin: 'user' }) => Promise<string>;
  removeInsertedCSS: (key: string) => Promise<void>;
}

/** An account view as the stylesheet tracker sees it. */
export interface StylableView {
  webContents: StylableWebContents;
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
  private readonly keys = new WeakMap<StylableView, string>();
  private readonly log: InjectedCssLogger;

  constructor(options: { log?: InjectedCssLogger } = {}) {
    this.log = options.log ?? { warn: () => {} };
  }

  /**
   * Styles an account view at navigation commit, replacing any sheet already
   * there. The previous sheet is removed first so a repeated inject does not
   * stack a second style block.
   *
   * Returns whether the sheet was inserted. A caller that styles a companion
   * document only after the top sheet lands reads this to skip that follow-up
   * when the insert failed.
   */
  public async inject(view: StylableView, css: string): Promise<boolean> {
    const contents = view.webContents;
    if (!contents || contents.isDestroyed()) {
      return false;
    }

    const previous = this.keys.get(view);
    if (previous) {
      void contents.removeInsertedCSS(previous).catch(() => {});
    }

    // Logged here rather than at the call sites, which all discard the result.
    // A failed inject is the most visible defect the app has: light Gmail under
    // a dark filter, or the sidebar and ads back, and it previously left no line.
    try {
      const key = await contents.insertCSS(css, { cssOrigin: 'user' });
      this.keys.set(view, key);
      return true;
    } catch (err) {
      this.log.warn('Could not inject the account stylesheet; the page may render unstyled:', err);
      return false;
    }
  }

  /** Drops what styles an account view, called from `onRelease`. */
  public dispose(view: StylableView): void {
    this.keys.delete(view);
  }
}
