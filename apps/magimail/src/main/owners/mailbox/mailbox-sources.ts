import { session, type WebContentsView } from 'electron';
import {
  calculateAggregateUnread,
  configureGoogleSession,
  type AccountConfig,
  type AccountId,
} from '@magic-apps/core';
import type { AccountChange, AccountStore } from '../accounts/account-store.js';
import type { AppSettings } from '../settings/settings-store.js';
import type { NotificationCategory } from '../../../lib/constants.js';
import type { ArrivalBadgeState } from '../dock/dock.js';
import {
  filterAccountsByFocus,
  getActiveFocusFilter,
} from '../focus-filter/focus-filter-manager.js';
import type { ThreadActionDriver } from '../../thread-actions/types.js';
import { HybridFeedSource, forgetMailboxAccount } from './hybrid-feed-source.js';
import type {
  MailboxChangeEvent,
  MailboxPollEvent,
  MailboxSource,
  TriageAction,
  VerificationCodeCandidate,
  VerificationCodeItem,
} from './types.js';

/** The settings the mailbox owner reads when it creates a source. */
export interface MailboxSourcesSettings {
  loadSettings: () => AppSettings;
}

/** The window-side collaborators a source asks for while a main window exists. */
export interface MailboxWindowHost {
  getView(accountId: AccountId): WebContentsView | undefined;
  wake(
    accountId: AccountId,
    options?: { initialUrl?: string },
  ): Promise<{ view: WebContentsView; release: () => void } | undefined>;
  holdMailAction?(accountId: AccountId, threadId: string, action: TriageAction): void;
  handleInboxSourceStatus?(accountId: AccountId, available: boolean): void;
  handleInboxCategoryCounts?(accountId: AccountId, counts: Map<NotificationCategory, number>): void;
  recordPollCategoryCounts?(accountId: AccountId, counts: Map<NotificationCategory, number>): void;
  handleMailboxChanged?(): void;
}

export interface MailboxSourcesOptions {
  threadActionDriver?: ThreadActionDriver;
  /** Poll results reach main even when there is no window to show them in. */
  onPollResult?: (event: MailboxPollEvent) => void;
  onUnreadChanged?: (accounts: AccountConfig[], totalUnread: number) => void;
  /**
   * Arrival counts changed: seeded from disk, reported by a poll or dropped with a removed
   * account. Only the dock badge reads them, so the sum travels with the report; the seeds
   * the launch starts from are reported by `reportArrivals`, once main owns this object.
   */
  onArrivalsChanged?: (arrivals: ArrivalBadgeState) => void;
}

/**
 * The categories a display surface counts, given the notification settings.
 *
 * The mailbox source reports per-category facts and answers a query; which
 * categories a surface includes is decided here, because this owner reads both the
 * settings and the accounts. `off` means "do not pull attention", which for the
 * dock badge means "do not count"; the menu bar and widgets ask for everything.
 */
function countedCategories(
  notifications: Record<string, string> | undefined,
): Set<NotificationCategory> {
  const all: NotificationCategory[] = ['primary', 'updates', 'promotions', 'social', 'forums'];
  return new Set(all.filter((cat) => notifications?.[cat] !== 'off'));
}

/**
 * The app's mailbox sources and their arrival counts, owned by main for the life of
 * the process.
 *
 * A window's `AccountsManager` supplies views and wake callbacks only while it exists,
 * so closing and rebuilding the window reuses the same source per account instead of
 * starting another poller. Background polling, notifications and account removal keep
 * working with no main window.
 *
 * Building it reports nothing: main assigns the owner only after the constructor
 * returns, so the arrival counts it seeds from disk are reported by `reportArrivals`.
 */
export class MailboxSources {
  private readonly sources = new Map<AccountId, MailboxSource>();
  /**
   * Unhandled new arrivals per account, as last reported by its poller.
   *
   * Only the feed can answer this, so unlike the unread count it is never
   * blended with the sidebar observer; the DOM knows what is unread, not what
   * arrived. That costs the `newArrivals` badge mode the observer's instant
   * update, but a mailbox change hint re-polls within a second of the click.
   */
  private readonly arrivalsByAccount = new Map<AccountId, number>();
  /**
   * Accounts whose last feed response was cut short, so their arrival count may
   * be short too. One such account makes the whole badge a floor rather than a
   * total; the number spans every focused account, and a "+" on any part of it
   * is a "+" on the sum.
   */
  private readonly arrivalsIncompleteByAccount = new Set<AccountId>();
  /**
   * Accounts whose Atom feed a Workspace administrator is refusing. Kept with the mailbox
   * owner because it is read from the same poll results that set the auth flag.
   */
  private readonly restrictedAccounts = new Set<AccountId>();
  /** Last applied unread total logged per account, so unchanged polls stay at debug level. */
  private readonly lastLoggedPollApplied = new Map<AccountId, number | undefined>();
  private host: MailboxWindowHost | null = null;
  private readonly unsubscribeStore: () => void;

  constructor(
    private readonly store: AccountStore,
    private readonly settingsStore: MailboxSourcesSettings,
    private readonly options: MailboxSourcesOptions = {},
  ) {
    for (const account of this.store.list()) {
      this.addSource(account);
    }
    this.unsubscribeStore = this.store.onChanged((change) => this.handleStoreChange(change));
  }

  /** Stops following the account store once the process is shutting down. */
  public dispose(): void {
    this.unsubscribeStore();
  }

  /** Registers the window that answers view and wake callbacks while it exists. */
  public setWindowHost(host: MailboxWindowHost): void {
    this.host = host;
  }

  /** Clears the window callbacks only if this host is still the current one. */
  public detachWindowHost(host: MailboxWindowHost): void {
    if (this.host !== host) return;
    this.host = null;
    // With no window there is no focused account and no page reporting missing tabs,
    // so the pollers return to their background cadence.
    for (const source of this.sources.values()) {
      source.setFocusAndMissingCategories(false, []);
    }
  }

  public getMailboxSource(accountId: AccountId): MailboxSource | undefined {
    return this.sources.get(accountId);
  }

  public getMailboxSources(): Map<AccountId, MailboxSource> {
    return this.sources;
  }

  public async getLatestVerificationCode(maxAgeMs?: number): Promise<VerificationCodeItem | null> {
    const sources = [...this.sources.values()];
    const results = await Promise.all(sources.map((s) => s.getLatestVerificationCode(maxAgeMs)));
    const valid = results
      .filter((r): r is VerificationCodeItem => r !== null)
      .sort((a, b) => b.receivedAt - a.receivedAt);
    const candidates = sources
      .map((s) => s.getVerificationCodeCandidate?.(maxAgeMs) ?? null)
      .filter((candidate): candidate is VerificationCodeCandidate => candidate !== null)
      .sort((a, b) => b.receivedAt - a.receivedAt);
    const newestFast = valid[0];
    const newestCandidate = candidates[0];

    // A newer verification-looking message may have no code in its snippet while an
    // older message already did. Ask Gmail about the newer one first; only fall back
    // to the older fast code if that lookup finds nothing.
    if (newestCandidate && (!newestFast || newestCandidate.receivedAt > newestFast.receivedAt)) {
      const code = await this.sources
        .get(newestCandidate.accountId)
        ?.lookupVerificationCode?.(newestCandidate.messageId, newestCandidate.threadId);
      if (code) return { ...newestCandidate, code };
    }

    return newestFast ?? null;
  }

  public setPollIntervals(acSeconds: number, batterySeconds: number): void {
    for (const source of this.sources.values()) {
      source.setPollIntervals(acSeconds, batterySeconds);
    }
  }

  public requestImmediatePoll(): void {
    for (const source of this.sources.values()) {
      source.requestImmediatePoll();
    }
  }

  public stopMailboxSources(): void {
    for (const source of this.sources.values()) {
      source.stop();
    }
  }

  public updateNotificationSettings(settings: Record<string, string>): void {
    for (const source of this.sources.values()) {
      source.updateNotificationSettings(settings);
    }
  }

  /** Records what a poll learned about arrivals without touching its unread count. */
  public recordArrivalMetadata(
    accountId: AccountId,
    newArrivalCount?: number,
    arrivalsIncomplete?: boolean,
  ): void {
    if (newArrivalCount === undefined && arrivalsIncomplete === undefined) return;
    if (newArrivalCount !== undefined) {
      this.arrivalsByAccount.set(accountId, newArrivalCount);
    }
    if (arrivalsIncomplete !== undefined) {
      if (arrivalsIncomplete) this.arrivalsIncompleteByAccount.add(accountId);
      else this.arrivalsIncompleteByAccount.delete(accountId);
    }
    this.reportArrivals();
  }

  /**
   * Reports the focused arrival total to the owner of the dock badge.
   *
   * Main calls this once after construction for the counts seeded from disk, and after
   * the launch has read the stored Focus Filter, so the total it reports leaves out the
   * accounts the filter excludes. The seeds are adopted silently, because main assigns
   * this object only once it has been built and a callback from inside the constructor
   * would reach surfaces with no owner yet. A poll and a removed account report their
   * total the same way.
   */
  public reportArrivals(): void {
    this.options.onArrivalsChanged?.(this.getFocusedArrivals());
  }

  /** New arrivals across the accounts the Focus Filter includes, and whether the sum may be short. */
  public getFocusedArrivals(): ArrivalBadgeState {
    let count = 0;
    let incomplete = false;
    for (const account of this.getFocusedAccounts()) {
      count += this.arrivalsByAccount.get(account.id) ?? 0;
      if (this.arrivalsIncompleteByAccount.has(account.id)) incomplete = true;
    }
    return { count, incomplete };
  }

  /** Updates the account's auth flag without needing a window to do it. */
  public setAccountAuthRequired(accountId: AccountId, needsAuth: boolean): void {
    const account = this.store.get(accountId);
    if (!account || Boolean(account.needsAuth) === needsAuth) return;

    this.store.update(accountId, (current) => {
      current.needsAuth = needsAuth;
    });
    const focused = this.getFocusedAccounts();
    const total = calculateAggregateUnread(focused);
    this.options.onUnreadChanged?.(focused, total);
  }

  /** Whether any tracked account's Atom feed is refused by a Workspace administrator. */
  public hasRestrictedAccounts(): boolean {
    return this.restrictedAccounts.size > 0;
  }

  /** Whether the applied unread total changed, so the caller should log the poll at info level. */
  public rememberPollApplied(accountId: AccountId, applied: number | undefined): boolean {
    if (
      this.lastLoggedPollApplied.has(accountId) &&
      this.lastLoggedPollApplied.get(accountId) === applied
    ) {
      return false;
    }
    this.lastLoggedPollApplied.set(accountId, applied);
    return true;
  }

  /** Drops account-keyed poll state for accounts that are no longer configured. */
  public forgetAccountState(liveAccountIds: readonly AccountId[]): void {
    const live = new Set(liveAccountIds);
    for (const id of this.restrictedAccounts) {
      if (!live.has(id)) this.restrictedAccounts.delete(id);
    }
    for (const id of this.lastLoggedPollApplied.keys()) {
      if (!live.has(id)) this.lastLoggedPollApplied.delete(id);
    }
  }

  /** Stops a removed account's source and clears everything persisted for it. */
  public forgetAccount(accountId: AccountId): void {
    const source = this.sources.get(accountId);
    if (source) {
      source.forget();
      this.sources.delete(accountId);
    } else {
      forgetMailboxAccount(accountId);
    }
    this.arrivalsByAccount.delete(accountId);
    this.arrivalsIncompleteByAccount.delete(accountId);
    this.restrictedAccounts.delete(accountId);
    this.lastLoggedPollApplied.delete(accountId);
    this.reportArrivals();
  }

  private getFocusedAccounts(): AccountConfig[] {
    return filterAccountsByFocus(this.store.list(), getActiveFocusFilter());
  }

  private handleStoreChange(change: AccountChange): void {
    if (change.type === 'added') {
      // An account added after the launch brings its own saved count, which the badge has
      // not seen yet; the launch's own seeds are reported by main instead.
      if (this.addSource(change.account)) this.reportArrivals();
    } else if (change.type === 'removed') {
      this.forgetAccount(change.account.id);
    }
  }

  /** Builds a source for the account, seeding its saved arrival count without reporting it. */
  private addSource(account: AccountConfig): boolean {
    if (this.sources.has(account.id)) return false;
    configureGoogleSession(session.fromPartition(account.partition));
    const source = this.createSource(account);
    this.sources.set(account.id, source);
    this.arrivalsByAccount.set(account.id, source.getArrivalCount?.() ?? 0);
    return true;
  }

  private createSource(account: AccountConfig): MailboxSource {
    const settings = this.settingsStore.loadSettings();
    const source = new HybridFeedSource(account.id, {
      getView: (accountId) => this.host?.getView(accountId),
      getAccountContext: (accountId) => {
        const current = this.store.get(accountId);
        return current ? { partition: current.partition } : undefined;
      },
      partition: account.partition,
      notificationSettings: settings.notifications || {},
      pollIntervalSeconds: settings.pollIntervalSeconds,
      pollIntervalBatterySeconds: settings.pollIntervalBatterySeconds,
      threadActionDriver: this.options.threadActionDriver,
      wake: (accountId, options) => this.wake(accountId, options),
      onActionHeld: (accountId, threadId, action) =>
        this.host?.holdMailAction?.(accountId, threadId, action),
      onSourceStatus: (accountId, available) =>
        this.host?.handleInboxSourceStatus?.(accountId, available),
      onCategoryCounts: (accountId, counts) =>
        this.host?.handleInboxCategoryCounts?.(accountId, counts),
      onPollResult: (result) => this.handlePollResult(result),
    });

    source.onChanged((event) => {
      this.handleMailboxChange(event, source);
    });

    return source;
  }

  private wake(
    accountId: AccountId,
    options?: { initialUrl?: string },
  ): Promise<{ view: WebContentsView; release: () => void } | undefined> {
    if (!this.host) return Promise.resolve(undefined);
    return this.host.wake(accountId, options);
  }

  private handleMailboxChange(event: MailboxChangeEvent, source: MailboxSource): void {
    if (!this.store.get(event.accountId)) return;
    // The source emits only when the mailbox changed. Do not second-guess it with
    // a count comparison: a row can change while the total stays the same.
    const badgeTotal = source.getUnreadCountFor(
      countedCategories(this.settingsStore.loadSettings().notifications),
    );
    this.store.updateRuntime(event.accountId, (account) => {
      account.unreadCount = Math.max(0, event.unread.total);
      account.badgeUnreadCount = Math.max(0, badgeTotal);
    });
    const focused = this.getFocusedAccounts();
    const total = calculateAggregateUnread(focused);
    // The unread report writes the dock badge as part of the attention surfaces, so the
    // badge is not written here as well.
    this.host?.handleMailboxChanged?.();
    this.options.onUnreadChanged?.(focused, total);
  }

  private handlePollResult(result: MailboxPollEvent): void {
    // A poll that was already in flight when its account was removed must not
    // resurrect its arrival count or report it to the rest of the app.
    if (!this.store.get(result.accountId)) return;
    if (result.status === 'ok') {
      this.restrictedAccounts.delete(result.accountId);
      this.setAccountAuthRequired(result.accountId, false);
      if (result.categoryCounts) {
        this.host?.recordPollCategoryCounts?.(result.accountId, result.categoryCounts);
      }
      this.recordArrivalMetadata(
        result.accountId,
        result.newArrivalCount,
        result.arrivalsIncomplete,
      );
    } else if (result.status === 'auth_required') {
      this.restrictedAccounts.delete(result.accountId);
      this.setAccountAuthRequired(result.accountId, true);
    } else if (result.status === 'restricted') {
      this.restrictedAccounts.add(result.accountId);
    }
    this.options.onPollResult?.(result);
  }
}
