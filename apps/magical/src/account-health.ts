import type { SourceHealth } from './calendar-poller.js';
import type { AccountId } from '@magic-apps/core';

/**
 * How each account's last calendar read went, as the surfaces outside the popover need it.
 *
 * Held here rather than asked of `CalendarService` because the toolbar and the Settings
 * window are redrawn on their own occasions (adding an account, switching account,
 * answering an invitation) and none of those is a poll. This owner is readable at any of
 * those moments and drops entries for accounts that have gone.
 */
export class AccountHealth {
  private readonly health = new Map<string, SourceHealth>();

  /** Records the latest health and returns the previous value for change detection. */
  public set(accountId: string, health: SourceHealth): SourceHealth | undefined {
    const previous = this.health.get(accountId);
    this.health.set(accountId, health);
    return previous;
  }

  /** Accounts whose session has expired, which is the one failure the user can fix. */
  public needsSignIn(): Set<string> {
    const ids = new Set<string>();
    for (const [id, health] of this.health) if (health === 'signed-out') ids.add(id);
    return ids;
  }

  public forgetAccounts(live: ReadonlySet<AccountId | string>): void {
    for (const id of [...this.health.keys()]) if (!live.has(id)) this.health.delete(id);
  }
}
