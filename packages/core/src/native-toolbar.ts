import * as fs from 'node:fs';
import type { BaseWindow } from 'electron';
import { TOOLBAR_HEIGHT } from './constants.js';
import type { LogSink } from './types.js';
import type { UiTemplateReader, UiTranslator } from './ui-strings.js';

export interface ToolbarAccount {
  id: string;
  name: string;
  color: string;
  partition?: string;
  unreadCount?: number;
  email?: string;
  excludedByFocus?: boolean;
  disabledByFocus?: boolean;
  needsAuth?: boolean;
}

export type ActionHandler = (action: string, value: string) => void;

/**
 * The toolbar's user-visible strings, keyed by the app's UI-catalogue key.
 *
 * The in-process addon is a dylib loaded into Electron, not a bundle, so it has
 * no resource bundle for Foundation to localise from and `swift build` does not
 * compile a String Catalog. The app already authors and validates these strings
 * in `ui-strings.json`, so it pushes them over the same JSON bridge that carries
 * the accounts and invitations. See `docs/shared/native-ui.md#localised-labels`.
 */
export type ToolbarLabels = Record<string, string>;

/**
 * The toolbar strings both apps define, because shared `SuiteNative` code reads
 * them (`ToolbarLabelKey` in Swift names the same keys). An app asserts they exist
 * with this list, which is what `DIAGNOSTICS_DIALOG_KEYS` does for the dialog.
 */
export const SHARED_TOOLBAR_LABEL_KEYS = [
  'toolbar.search',
  'toolbar.signInRequired',
  'toolbar.account.unknown',
] as const;

/**
 * The shared toolbar strings that carry placeholders and are therefore sent as
 * templates: the account switcher fills in an account's name, its unread count
 * and its shortcut on the native side.
 */
export const SHARED_TOOLBAR_TEMPLATE_KEYS = [
  'toolbar.account.noUnread',
  'toolbar.account.oneUnread',
  'toolbar.account.unread',
  'toolbar.account.signInRequired',
] as const;

/** Resolves the label set both toolbars carry, so neither app writes it twice. */
export function sharedToolbarLabels(
  uiString: UiTranslator,
  uiStringTemplate: UiTemplateReader,
): ToolbarLabels {
  const labels: ToolbarLabels = {};
  for (const key of SHARED_TOOLBAR_LABEL_KEYS) {
    labels[key] = uiString(key);
  }
  for (const key of SHARED_TOOLBAR_TEMPLATE_KEYS) {
    labels[key] = uiStringTemplate(key);
  }
  return labels;
}

export interface NativeToolbarAddon {
  init(dylibPath: string, callback: (action: string, value: string) => void): void;
  attach(nativeWindowHandle: Buffer): void;
  detach(): void;
  updateAccounts(json: string): void;
  /** Optional: an addon built before the labels bridge existed does not expose it. */
  updateLabels?(json: string): void;
  runCustomization(): void;
  setItemEnabled(itemId: string, enabled: boolean): void;
  hasApplicationForUrl?(url: string): boolean;
  /**
   * The dylib's own diagnostics, as the level Swift wrote them under and the category.
   *
   * Optional: an addon built before the sink existed does not expose it.
   */
  setLogSink?(sink: (level: string, category: string, message: string) => void): void;
  /**
   * Finishes the log sink on quit, so nothing calls into a released handle.
   *
   * Optional: an addon built before the close existed does not expose it.
   */
  closeLogSink?(): void;
}

export function findFirstCandidate(candidates: string[]): string {
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error(`Not found: tried ${candidates.join(', ')}`);
}

export interface NativeToolbarOptions {
  addonPaths: string[];
  dylibPaths: string[];
  logPrefix?: string;
  /** Where diagnostics go. Defaults to `console`. */
  logger?: LogSink;
  /**
   * The logger a Swift category's lines go to, built from the category itself.
   *
   * The category is Swift's own name for a surface, such as `Tray` or `Settings`, so it
   * belongs in the scope rather than in the message, exactly as `createLogger('Share')`
   * puts a TypeScript subsystem there. Defaults to `logger`.
   */
  loggerForCategory?: (category: string) => LogSink;
}

/**
 * Sends the dylib's `HelperLog` lines into the app's log file.
 *
 * The surfaces run inside Electron Main, so their stderr is Electron's and reaches nothing
 * in a packaged build. Without this the only trace of a tray or Settings fault is OSLog, on
 * the machine that produced it, and a bug report arrives missing the lines that explain it.
 *
 * A dylib that cannot wire the sink costs those lines and nothing else, so a failure is a
 * warning rather than a thrown error: the toolbar still works and the tray still opens.
 */
export function wireHelperLog(
  addon: Pick<NativeToolbarAddon, 'setLogSink'>,
  options: Pick<NativeToolbarOptions, 'logger' | 'loggerForCategory' | 'logPrefix'>,
): void {
  const fallback = options.logger ?? console;
  const prefix = options.logPrefix ?? '[NativeToolbar]';
  if (!addon.setLogSink) {
    // Both halves of a version skew look the same from here: nothing arrives. Say which one
    // it is, or the next person reads a log with no `(Tray)` lines and no reason why.
    fallback.warn(`${prefix} this addon exposes no log sink; the dylib's lines stay on OSLog`);
    return;
  }
  try {
    addon.setLogSink((level, category, message) => {
      const scoped = options.loggerForCategory?.(category) ?? fallback;
      const write = level === 'E' ? scoped.error : level === 'W' ? scoped.warn : scoped.info;
      // Called on the scope, because electron-log's methods read `this`.
      write.call(scoped, message);
    });
  } catch (err) {
    fallback.warn(`${prefix} the dylib's diagnostics will not reach this log:`, err);
  }
}

/**
 * Shuts the sink down before the process goes away.
 *
 * Called on quit, after the surfaces have been told to tear down, so the lines their teardown
 * raises are already queued: releasing the queue still delivers those, and a line produced
 * afterwards goes to stderr and Unified Logging only.
 *
 * A failure here cannot be worth a warning the user sees or an error that stops the quit, so
 * it is a warning in the log and the app exits either way.
 */
export function closeHelperLog(
  addon: Pick<NativeToolbarAddon, 'closeLogSink'>,
  options: Pick<NativeToolbarOptions, 'logger' | 'logPrefix'>,
): void {
  try {
    addon.closeLogSink?.();
  } catch (err) {
    (options.logger ?? console).warn(
      `${options.logPrefix ?? '[NativeToolbar]'} the log sink did not close cleanly:`,
      err,
    );
  }
}

/**
 * Shared Native Toolbar lifecycle manager.
 *
 * Encapsulates:
 * - Locating the in-process .node addon and Swift .dylib
 * - Thread-safe action callback correlation
 * - Electron BaseWindow handle unwrapping and sheet offsetting
 * - Serializing accounts with Focus filter state
 * - Item enabled/disabled state forwarding
 */
export class NativeToolbarManager<TAddon extends NativeToolbarAddon = NativeToolbarAddon> {
  private addon: TAddon | null = null;
  private actionHandler: ActionHandler | null = null;

  constructor(private readonly options: NativeToolbarOptions) {}

  public loadAddon(): TAddon {
    if (this.addon) return this.addon;

    const addonPath = findFirstCandidate(this.options.addonPaths);
    const dylibPath = findFirstCandidate(this.options.dylibPaths);

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const addon = require(addonPath) as TAddon;
    addon.init(dylibPath, (action: string, value: string) => {
      this.actionHandler?.(action, value);
    });

    // Assigned only once `init` has returned. A dylib that refuses to load throws out of
    // `init`, and caching it first left every later call handing back an object whose
    // symbol pointers aimed at an image that had already been closed.
    this.addon = addon;

    wireHelperLog(addon, this.options);

    return addon;
  }

  public loadedAddon(): TAddon | null {
    return this.addon;
  }

  public setActionHandler(handler: ActionHandler): void {
    this.actionHandler = handler;
  }

  public attach(mainWindow: BaseWindow, sheetOffset: number = TOOLBAR_HEIGHT): void {
    const a = this.loadAddon();
    const handle = mainWindow.getNativeWindowHandle();
    a.attach(handle);
    mainWindow.setSheetOffset(sheetOffset);
  }

  public detach(): void {
    this.addon?.detach();
  }

  public updateLabels(labels: ToolbarLabels): void {
    this.addon?.updateLabels?.(JSON.stringify({ labels }));
  }

  public updateAccounts(accounts: ToolbarAccount[], activeAccountId: string): void {
    this.addon?.updateAccounts(
      JSON.stringify({
        accounts: accounts.map((a) => ({
          id: a.id,
          name: a.name,
          color: a.color,
          unreadCount: a.unreadCount ?? 0,
          excludedByFocus: Boolean(a.excludedByFocus),
          disabledByFocus: Boolean(a.disabledByFocus),
          needsAuth: Boolean(a.needsAuth),
        })),
        activeAccountId,
      }),
    );
  }

  public runCustomization(): void {
    this.addon?.runCustomization();
  }

  public setItemEnabled(itemId: string, enabled: boolean): void {
    try {
      this.loadAddon().setItemEnabled?.(itemId, enabled);
    } catch (err) {
      (this.options.logger ?? console).warn(
        `${this.options.logPrefix ?? '[NativeToolbar]'} setItemEnabled unavailable:`,
        err,
      );
    }
  }
}
