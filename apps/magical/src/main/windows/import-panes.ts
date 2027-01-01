import type { WebContentsView } from 'electron';
import { viewIsAlive, type AccountId } from '@magic-apps/core';
import { createLogger, redactUrl } from '@magic-apps/core/logger';
import { layoutCalendarView, type ViewBounds } from '../../lib/window-layout.js';
import { uiString } from '../../lib/strings.js';
import {
  preparePane,
  releaseDebugger,
  runImport,
  type IcsImportOutcome,
} from '../platform/ics-import.js';
import {
  prepareWebcalPane,
  runWebcalSubscription,
  type WebcalSubscriptionOutcome,
} from '../platform/webcal-import.js';
import type { CalendarAccount } from '../owners/accounts/accounts.js';

/**
 * import-panes.ts
 *
 * Drives Google Calendar's own Import and "From URL" panes, the hidden view
 * and the on-screen fallback. The page-driving lives in `platform/ics-import.ts`
 * and `platform/webcal-import.ts`; this owns when each is used and who the
 * account view is.
 */
export interface ImportPanesOptions {
  /** The configured account with this id, so the pane shares its session. */
  findAccount(accountId: AccountId): CalendarAccount | undefined;
  /** Builds an off-screen `WebContentsView` on the account's partition. */
  createWorkerView(account: CalendarAccount): WebContentsView;
  /** Puts an account's own view on screen, for the fallback. */
  switchAccount(accountId: AccountId): void;
  /** The account's view, once it exists. */
  viewFor(accountId: AccountId): WebContentsView | undefined;
  /** The window's current content size, `[width, height]`. */
  getContentSize(): number[];
  /** Whether the companion sidebar is currently shown. */
  sidebarVisible(): boolean;
}

const log = createLogger('Accounts');

export class ImportPanes {
  constructor(private readonly options: ImportPanesOptions) {}

  /**
   * Imports an `.ics` file into one account, through Google Calendar's own Import pane.
   *
   * The pane is driven in a view of its own rather than in the account's, so the user's
   * calendar stays on the day they were looking at. That view shares the account's
   * partition, so it is the same signed-in session Google sees; it is never added to the
   * window, and it is destroyed either way.
   *
   * When the pane cannot be driven to a confirmed result, the same pane is put on screen
   * in the account's own view with the file already in its input. A changed page then
   * costs the user a click rather than the feature.
   */
  public async importIcsFile(accountId: AccountId, filePath: string): Promise<IcsImportOutcome> {
    const account = this.options.findAccount(accountId);
    if (!account) {
      return { kind: 'unconfirmed', reason: uiString('dialog.ics.reason.accountMissing') };
    }

    log.info(`Importing an .ics file into account ${accountId}`);
    const worker = this.options.createWorkerView(account);
    // Laid out, though never shown: Google renders the pane against the viewport, and a
    // zero-sized one leaves the controls unrendered for the selectors to miss.
    worker.setBounds(this.workerBounds());

    let outcome: IcsImportOutcome;
    try {
      outcome = await runImport(worker, filePath);
    } catch (error) {
      log.error('Import failed while driving the pane:', error);
      outcome = { kind: 'unconfirmed', reason: uiString('dialog.ics.reason.paneUnavailable') };
    } finally {
      releaseDebugger(worker);
      if (viewIsAlive(worker)) worker.webContents.close();
    }

    if (outcome.kind === 'unconfirmed') await this.revealImportPane(accountId, filePath);
    return outcome;
  }

  /**
   * Subscribes an account to a webcal / iCal feed using Google's "From URL" pane.
   */
  public async subscribeWebcal(
    accountId: AccountId,
    feedUrl: string,
  ): Promise<WebcalSubscriptionOutcome> {
    const account = this.options.findAccount(accountId);
    if (!account) {
      return { kind: 'unconfirmed', reason: uiString('dialog.webcal.reason.accountMissing') };
    }

    log.info(`Subscribing to webcal feed in account ${accountId}: ${redactUrl(feedUrl)}`);
    const worker = this.options.createWorkerView(account);
    worker.setBounds(this.workerBounds());

    let outcome: WebcalSubscriptionOutcome;
    try {
      outcome = await runWebcalSubscription(worker, feedUrl);
    } catch (error) {
      log.error('Webcal subscription failed while driving the pane:', error);
      outcome = { kind: 'unconfirmed', reason: uiString('dialog.webcal.reason.paneUnavailable') };
    } finally {
      if (viewIsAlive(worker)) worker.webContents.close();
    }

    if (outcome.kind === 'unconfirmed') {
      await this.revealWebcalPane(accountId, feedUrl);
    }
    return outcome;
  }

  /**
   * Shows the From URL pane in the account's own view, optionally with a feed URL already entered.
   */
  public async revealWebcalPane(accountId: AccountId, feedUrl = ''): Promise<void> {
    this.options.switchAccount(accountId);
    const view = this.options.viewFor(accountId);
    if (!viewIsAlive(view)) return;

    log.info(`Falling back to the on-screen From URL pane for account ${accountId}`);
    try {
      await prepareWebcalPane(view, feedUrl);
    } catch (error) {
      log.error('Could not prepare the on-screen webcal pane:', error);
    }
  }

  /**
   * Shows the Import pane in the account's own view, file already loaded.
   *
   * The fallback, and deliberately a full navigation: the user is being handed a page to
   * finish by hand, so it has to be the page they are looking at.
   */
  private async revealImportPane(accountId: AccountId, filePath: string): Promise<void> {
    this.options.switchAccount(accountId);
    const view = this.options.viewFor(accountId);
    if (!viewIsAlive(view)) return;

    log.info(`Falling back to the on-screen import pane for account ${accountId}`);
    try {
      await preparePane(view, filePath);
    } catch (error) {
      log.error('Could not prepare the on-screen import pane:', error);
    } finally {
      releaseDebugger(view);
    }
  }

  /** The bounds a hidden pane gets: the same ones the account views are laid out at. */
  private workerBounds(): ViewBounds {
    const [width, height] = this.options.getContentSize();
    return layoutCalendarView(width, height, {
      sidebarVisible: this.options.sidebarVisible(),
    });
  }
}
