---
paths:
  - 'packages/core/src/session.ts'
  - 'packages/core/src/secret-file.ts'
  - 'apps/magimail/src/main/owners/accounts/account-store.ts'
  - 'apps/magimail/src/main/windows/accounts-manager.ts'
  - 'apps/magical/src/main/owners/accounts/accounts.ts'
  - 'apps/magical/src/main/windows/accounts-manager.ts'
  - 'apps/**/src/main/owners/settings/*.ts'
  - 'apps/magical/src/main/owners/calendar/calendar-identity.ts'
  - 'apps/magical/src/main/owners/calendar/calendar-observation.ts'
---

Read [`sessions-and-security.md`](../../docs/shared/sessions-and-security.md) before changing any of
this.

- **Never propose OAuth.** Accounts authenticate with session cookies; OAuth needs a Google
  verification process this project does not have.
- **Fetch through the account's session.** `ses.fetch` carries the partition's cookies; `net.fetch`
  and the global `fetch` do not.
- **Secret files fail closed.** On a decrypt failure `settings.json` is left alone for the session;
  every other sealed file is discarded and rebuilt. Getting this wrong destroys user settings.
