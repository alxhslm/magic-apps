import { session, type WebContentsView } from 'electron';
import {
  calculateAggregateUnread,
  configureGoogleSession,
  type AccountConfig,
  type AccountId,
} from '@magic-apps/core';
import type { AccountChange, AccountStore } from '../accounts/account-store.js';
import type { AppSettings } from '../settings/settings-store.js';
import type { DomUnreadReport, NotificationCategory } from '../../../lib/constants.js';
import {
  ALL_CATEGORIES,
  absentCategoriesForAccount,
  countedCategoryTotal,
  effectiveUnreadForAccount,
  isCategoryCounted,
  mergeCategoryCounts,
} from '../../../lib/unread-categories.js';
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
  return new Set(ALL_CATEGORIES.filter((category) => isCategoryCounted(category, notifications)));
}

/** What the sidebar, the local cache and the Atom sub-feeds have said about one account. */
interface CategoryState {
  /** The latest count seen for each category, from whichever source reported it last. */
  known: Map<NotificationCategory, number>;
  /** Categories whose known count came from the inbox cache. */
  cacheDerived: Set<NotificationCategory>;
  /** The last sidebar report the account's page produced. */
  report?: DomUnreadReport;
  /** Whether an Inbox source answered for the account; undefined until one is asked. */
  inboxSourceAvailable?: boolean;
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
  /**
   * Per-account category state, held here rather than with the window that supplied the page.
   *
   * The sidebar report, the counts the cache and the sub-feeds last gave, and whether an
   * Inbox source answers all outlive the window: a rebuilt window reuses what this owner
   * already knows about the account's categories instead of polling blind until the page
   * reports again.
   */
  private readonly categoryStateByAccount = new Map<AccountId, CategoryState>();
  /** The account on screen and whether its window is active, as the window last reported. */
  private activeAccountId?: AccountId;
  private windowActive = false;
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
    this.activeAccountId = undefined;
    this.windowActive = false;
    // With no window there is no focused account and no page reporting missing tabs,
    // so the pollers return to their background cadence.
    for (const source of this.sources.values()) {
      source.setFocusAndMissingCategories(false, []);
    }
  }

  /**
   * Records the account on screen and whether its window is active, and tells every poller.
   *
   * Each poller is told the tabs its page leaves out either way; only the cadence follows the
   * focus, so the focused account polls fast and a background one at its configured interval.
   */
  public setActiveAccount(accountId: AccountId | undefined, windowActive: boolean): void {
    if (this.activeAccountId === accountId && this.windowActive === windowActive) return;
    this.activeAccountId = accountId;
    this.windowActive = windowActive;
    for (const [id, source] of this.sources) {
      source.setFocusAndMissingCategories(
        this.isFocusedAccount(id),
        this.getAbsentCategoriesForAccount(id),
      );
    }
  }

  /** The unread count to show for an account: the ledger's total, or the last one it had. */
  public getEffectiveUnreadForAccount(accountId: AccountId): number {
    return effectiveUnreadForAccount(
      this.sources.get(accountId)?.getUnreadCounts(),
      this.store.get(accountId)?.unreadCount ?? 0,
    );
  }

  /**
   * Records the sidebar report an account's page produced.
   *
   * The report is the only thing that says which category tabs the page really shows, so it
   * decides whether the account needs the Atom sub-feeds to count the rest.
   */
  public handleDomUnreadReport(accountId: AccountId, report: DomUnreadReport): void {
    this.categoryStateFor(accountId).report = report;
    this.reportAbsentCategories(accountId);
  }

  /**
   * Drops an account's sidebar report once the page that produced it is gone.
   *
   * Deliberate: keeping a report with no page behind it would pin the absent categories to
   * whatever Gmail last showed, with no renderer left to correct it.
   */
  public forgetDomReport(accountId: AccountId): void {
    const state = this.categoryStateByAccount.get(accountId);
    if (state) state.report = undefined;
  }

  /** Categories the account needs the Atom sub-feeds for, because its page does not count them. */
  public getAbsentCategoriesForAccount(accountId: AccountId): NotificationCategory[] {
    const state = this.categoryStateByAccount.get(accountId);
    return absentCategoriesForAccount(
      state?.report,
      state?.inboxSourceAvailable,
      this.settingsStore.loadSettings().notifications,
    );
  }

  /** Recomputes the sub-feeds every account needs, after the notification settings changed. */
  public recalculateMissingCategories(): void {
    for (const account of this.store.list()) {
      this.reportAbsentCategories(account.id);
    }
  }

  /** Records whether the account's Inbox source can supply category counts. */
  public handleInboxSourceStatus(accountId: AccountId, available: boolean): void {
    const state = this.categoryStateFor(accountId);
    if (state.inboxSourceAvailable === available) return;
    state.inboxSourceAvailable = available;
    this.reportAbsentCategories(accountId);
  }

  /**
   * Folds an inbox-scoped category count into what is known for the account.
   *
   * Unlike the sidebar links and the Atom sub-feeds, which count archived mail as well, the
   * local cache counts only unread mail still in the Inbox, so its numbers win over the
   * sub-feed's once it has reported. The ledger owns the unread count as soon as it has any
   * state; before that a cache read is the only thing counting, so it moves the account's
   * count itself.
   */
  public handleInboxCategoryCounts(
    accountId: AccountId,
    counts: ReadonlyMap<NotificationCategory, number>,
  ): void {
    this.recordCategoryCounts(accountId, counts, true);

    const unread = this.sources.get(accountId)?.getUnreadCounts();
    if (unread?.hasState) return;
    const account = this.store.get(accountId);
    if (!account) return;

    const cacheTotal = countedCategoryTotal(
      counts,
      this.settingsStore.loadSettings().notifications,
    );
    const currentUnread = account.unreadCount ?? 0;
    const effectiveUnread = effectiveUnreadForAccount(unread, currentUnread, cacheTotal);
    // Only a changed total is worth announcing. The caller that reads the cache for the
    // widget snapshot also calls this, and `onUnreadChanged` runs that same snapshot read, so
    // announcing an unchanged total would re-enter it for as long as a renderer is awake.
    if (effectiveUnread === currentUnread) return;

    this.store.updateRuntime(accountId, (current) => {
      current.unreadCount = Math.max(0, effectiveUnread);
      current.badgeUnreadCount = Math.max(0, effectiveUnread);
    });
    const focused = this.getFocusedAccounts();
    const total = calculateAggregateUnread(focused);
    this.host?.handleMailboxChanged?.();
    this.options.onUnreadChanged?.(focused, total);
  }

  /**
   * Records what a poll's category sub-feeds reported.
   *
   * The count stays with the ledger, which the poll has already reconciled; this only keeps
   * the last known counts, so a cache-derived count is not overwritten by the account-wide
   * sub-feed.
   */
  public recordPollCategoryCounts(
    accountId: AccountId,
    counts: ReadonlyMap<NotificationCategory, number>,
  ): void {
    this.recordCategoryCounts(accountId, counts);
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

  /** Drops account-keyed poll and category state for accounts that are no longer configured. */
  public forgetAccountState(liveAccountIds: readonly AccountId[]): void {
    const live = new Set(liveAccountIds);
    for (const id of this.restrictedAccounts) {
      if (!live.has(id)) this.restrictedAccounts.delete(id);
    }
    for (const id of this.lastLoggedPollApplied.keys()) {
      if (!live.has(id)) this.lastLoggedPollApplied.delete(id);
    }
    for (const id of this.categoryStateByAccount.keys()) {
      if (!live.has(id)) this.categoryStateByAccount.delete(id);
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
    this.categoryStateByAccount.delete(accountId);
    this.reportArrivals();
  }

  private getFocusedAccounts(): AccountConfig[] {
    return filterAccountsByFocus(this.store.list(), getActiveFocusFilter());
  }

  /** The account's category state, created on first use. */
  private categoryStateFor(accountId: AccountId): CategoryState {
    let state = this.categoryStateByAccount.get(accountId);
    if (!state) {
      state = { known: new Map(), cacheDerived: new Set() };
      this.categoryStateByAccount.set(accountId, state);
    }
    return state;
  }

  /** Folds a report into the account's known counts, under the merge rule. */
  private recordCategoryCounts(
    accountId: AccountId,
    counts: ReadonlyMap<NotificationCategory, number>,
    isFromCache = false,
  ): void {
    const state = this.categoryStateFor(accountId);
    mergeCategoryCounts(state.known, state.cacheDerived, counts, isFromCache);
  }

  /** Whether this account is the one on screen in an active window. */
  private isFocusedAccount(accountId: AccountId): boolean {
    return this.windowActive && accountId === this.activeAccountId;
  }

  /**
   * Tells one account's poller which tabs its page leaves out.
   *
   * A focused account is asked to look as soon as it needs a sub-feed it has not read, because
   * the count it shows is the one on screen; a background account waits for its next poll.
   */
  private reportAbsentCategories(accountId: AccountId): void {
    const source = this.sources.get(accountId);
    if (!source) return;
    const absent = this.getAbsentCategoriesForAccount(accountId);
    const focused = this.isFocusedAccount(accountId);
    source.setFocusAndMissingCategories(focused, absent);
    if (focused && absent.length > 0) void source.handleMailboxChangeHint();
  }

  private handleStoreChange(change: AccountChange): void {
    if (change.type === 'added') {
      // An account added after the launch brings its own saved count, which the badge has
      // not seen yet; the launch's own seeds are reported by main instead.
      if (!this.addSource(change.account)) return;
      this.reportArrivals();
      // The new source's poller needs its sub-feed list now, so its first poll is not
      // wasted on an empty one while the window is still on another account.
      this.reportAbsentCategories(change.account.id);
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
      onSourceStatus: (accountId, available) => this.handleInboxSourceStatus(accountId, available),
      onCategoryCounts: (accountId, counts) => this.handleInboxCategoryCounts(accountId, counts),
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
        this.recordPollCategoryCounts(result.accountId, result.categoryCounts);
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
