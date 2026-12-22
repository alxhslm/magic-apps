# Third-party links

Event bodies, Google Tasks and emails frequently contain links to external productivity tools,
such as task managers (Todoist), issue trackers (Linear), notes (Notion), design tools (Figma)
and team chat (Slack).

Google wraps outbound links in tracking redirectors (`https://www.google.com/url?q=...`), and
invitations or emails forwarded through Microsoft 365 carry Outlook Safelinks. Both hide the
destination from anything that tries to recognise it.

Both Magimail and Magical unwrap tracking redirectors via `@magic-apps/core` before routing a link.

```mermaid
flowchart TD
  Trigger["External link click<br/>(email body, event description, task)"] --> Unwrap["unwrapRedirectors(url)<br/>(@magic-apps/core)"]
  Unwrap --> Native{"Zoom or Teams link,<br/>or Todoist in Magical?"}
  Native -->|yes| App["Native app via custom scheme<br/>(browser when no client)"]
  Native -->|no| Route["openExternalUrl(url, account)<br/>(@magic-apps/core)"]
  Route --> Cross{"Sister app installed,<br/>and a link to it?"}
  Cross -->|yes| Sister["Sister app via custom scheme<br/>(magimail:// or magical://)"]
  Cross -->|no| Choice{"browser set<br/>and not system?"}
  Choice -->|no| System["shell.openExternal<br/>default browser"]
  Choice -->|yes| Direct["/usr/bin/open -b browser<br/>with --profile-directory"]
  App --> Browser["Browser"]
  System --> Browser
  Direct --> Browser
```

## Redirector unwrapping in `@magic-apps/core`

`unwrapRedirectors` in `@magic-apps/core` (`packages/core/src/links.ts`) recursively strips known
tracking and protection wrappers up to three hops:

- **Google outbound redirectors**: URLs matching `google.com/url` or `*.google.com/url` extract the
  destination URL from the `q` or `url` query parameter.
- **Outlook Safelinks**: URLs matching `safelinks.protection.outlook.com` extract the target URL from
  the `url` query parameter.
- **Tracking & email analytics redirectors**: Extracts destination URLs from common redirect
  parameters (`url`, `q`, `dest`, `destination`, `target`, `redirect`, `link`, etc.) while protecting
  OAuth/SSO authorization flows.
- **Direct URLs**: URLs without tracking parameters pass through untouched.

## In-page companion panels

Certain links inside Google Workspace—notably clicking an event location in Google Calendar, or opening Keep, Tasks or add-on cards from message side actions—are not standard navigation or `window.open` requests. Google intercepts these clicks in-page and loads the target (such as Google Maps) into an embedded companion panel `iframe`. Because these actions do not invoke navigation or `window.open`, the link gate is never called; both apps scope their sidebar-hiding rules with `:not(:has(iframe))` so that loaded cards remain visible even when the empty companion rail is hidden.

## Desktop apps

There is no table of apps a host belongs to. A host table cannot tell whether the app claims a
particular path, and `open -b <app> <url>` reports success when the app ignores the URL, so a
wrong entry loses the link silently.

Instead the default is the browser, and the desktop app is reached one of two ways:

- **The site hands off.** Slack, Linear, Notion and Figma open their desktop app from their own
  web page.
- **We rewrite the scheme.** Both apps rewrite meeting links that appear in messages or
  calendar events and have a documented desktop scheme: Zoom (`zoommtg://`) and Microsoft
  Teams (`msteams://`), via `toNativeMeetingUrl` in `@magic-apps/core`. Magical also rewrites
  Todoist tasks and projects (`app.todoist.com/app/task/<id>` to `todoist://task?id=<id>`,
  and the same for projects). Each app asks LaunchServices via its native addon
  (`hasApplicationForUrl`) whether the scheme has a registered handler and falls back to
  the browser when it does not. In Magical, `openTodoistLinksInApp` (General) turns the Todoist
  rewrite off and `alwaysJoinInBrowser` keeps meeting links in the browser.

## The other app's own links

A Gmail address in a calendar event and a Calendar address in an email belong in the app that
already shows that data. `crossAppLink` in `@magic-apps/core` maps one app's web addresses to the
other's deep link:

| Link                                                            | Deep link                                                                     |
| :-------------------------------------------------------------- | :---------------------------------------------------------------------------- |
| `mail.google.com/mail/u/N/#inbox`                               | `magimail://inbox`                                                            |
| `mail.google.com/mail/u/N/#inbox/<thread>`                      | `magimail://thread/<thread>`                                                  |
| `mail.google.com/mail/u/N/#search/<query>`                      | `magimail://search?q=<query>`                                                 |
| `mail.google.com/mail/u/N/#snoozed`                             | `magimail://snoozed`                                                          |
| `mail.google.com/mail/u/N/#sent` (and mailbox views)            | `magimail://sent` (also `drafts`, `trash`, `snoozed`, etc.)                   |
| `mail.google.com/mail/u/N/#label/<name>`                        | `magimail://label/<name>`                                                     |
| `mail.google.com/mail/u/N/#category/<name>`                     | `magimail://category/<name>`                                                  |
| `mail.google.com/mail/?view=cm&to=…`                            | `magimail://compose?to=…`                                                     |
| `mail.google.com/mail/?extsrc=mailto&url=mailto:…`              | `magimail://compose?…`                                                        |
| `mail.google.com/mail/?th=…` (print/popout)                     | `magimail://thread/<thread>`                                                  |
| `mail.google.com/mail/u/N/#inbox/thread-f:<id>\|msg-f:<id>`     | `magimail://thread/thread-f:<id>`                                             |
| `mail.google.com/mail?extsrc=cal&plid=…`                        | `magimail://navigate?url=…` (resolves to thread)                              |
| Other Gmail URLs (settings, etc.)                               | `magimail://navigate?url=…`                                                   |
| `calendar.google.com/…/day/2026/11/5`                           | `magical://date?at=2026-11-05T00:00:00.000Z`                                  |
| `calendar.google.com/…?eid=<eid>`                               | `magical://event?eid=<eid>&action=reveal`                                     |
| `calendar.google.com/calendar/event?action=RESPOND&eid=…&rst=1` | `magical://event?eid=…&action=yes` (also `rst=2` -> `no`, `rst=3` -> `maybe`) |
| `calendar.google.com/…/r/search?q=<query>`                      | `magical://search?q=<query>`                                                  |
| `calendar.google.com/calendar/render?action=TEMPLATE…`          | `magical://create?text=…&dates=…`                                             |
| `tasks.google.com/…`                                            | `magical://tasks`                                                             |
| Other Calendar URLs (settings, etc.)                            | `magical://navigate?url=…`                                                    |

Google Calendar writes an email permalink as a thread joined to one message with a pipe,
`thread-f:<id>|msg-f:<id>`. The message half is ignored.

The `u/<n>` segment is the browser's sign-in order, not one of our account ids, so it is dropped.
When the originating account's email is known, `openExternalUrl` passes `account=<email>` in the
deep link. Both apps resolve `account` by internal id or verified email, activating the matching
account. When multiple accounts exist and `account` is omitted for a specific thread
(`magimail://thread/<id>`), event (`magical://event?eid=...`), calendar-source link
(`magimail://navigate?url=...extsrc=cal...`), or external template create
(`magical://create`), the app prompts with an account selector dialog rather than guessing
the active account. Generic routes (`open`, `inbox`, `search`, `tasks`, `date`, `snoozed`) fall back to the
active account.

Calendar events created automatically from Gmail (flights, reservations, confirmations) embed a source
link (`mail.google.com/mail?extsrc=cal&plid=...`). In the browser, this displays a stripped-down
standalone card webview. `crossAppLink` routes these to `magimail://navigate?url=...`; Magimail resolves
the server-side `plid` token in the background and opens the originating conversation natively in the
main window (`#inbox/<threadId>`). If resolution cannot be completed, the resolver window is cleanly
destroyed without popping up extra windows or navigating the main window away.

Email invitation links asking for an RSVP response (`calendar.google.com/calendar/event?action=RESPOND&eid=...&rst=...`)
route to Magical triage links (`magical://event?eid=...&action=yes|no|maybe`), applying the response
directly without moving the window. Print and popout links (`mail.google.com/mail/?th=...`) navigate
directly to the native thread view, while mailto links wrapped in Gmail's web handler
(`mail.google.com/mail/?extsrc=mailto&url=mailto:...`) unpack to `magimail://compose?...`.

The day path becomes midnight, because the calendar side either reveals an event,
which is a moment, or opens a day, which is a date.

`openExternalUrl` uses the deep link only when the other app is installed, asked by bundle id.
`URLForApplicationToOpenURL` answers `nil` for a custom scheme even where the app is there, so
the scheme question would make every deep link look unowned.

## Browser and Chromium profile

Two Google accounts signed in to the same Chromium browser share nothing, and a Meet link that
lands in the wrong profile asks to be let in. An account can therefore name a Chromium profile,
and the app a browser, for every link that leaves it.

| Setting                            | Where    | Answers                          |
| :--------------------------------- | :------- | :------------------------------- |
| `openLinksIn` (`settings.json`)    | General  | Which browser opens a link       |
| `browserProfile` (`accounts.json`) | Accounts | Which Google session it opens in |

Google's own domains are ordinary links: a Drive or Docs link opens in the browser and keeps the
account's profile.

### Resolving a profile

Profiles come from each browser's `Local State` (`profile.info_cache`), the one file Chrome, Brave
and Edge all write: directory name, display name, and the Google account signed in. An account's
`browserProfile` is `_auto` (the default), `_none`, or a profile directory. Firefox and Safari are
offered as browsers alone, so links open in the window each already has.

`_auto` means the profile signed in as the account's address, and nothing more: where no profile
carries that address the answer is `null`, which leaves `--profile-directory` off the launch line
so the browser uses whatever window it already has. Magical's `joinCall` and `openExternalLink`
require the event's account and refuse with a dialog when the id names nobody, instead of accepting
that fallback. `accounts.json` did not carry an address at
all, so each app reads it from Google's account chip once the page settles
(`ACCOUNT_EMAIL_SCRIPT` and `readAccountEmail` in `account-email.ts`) and treats the answer as
input rather than fact before storing it.

### Launching

`/usr/bin/open -b <bundleId> -n --args --profile-directory="<dir>" <url>`, because Chromium reads
`--profile-directory` only when it is starting. When the resolved profile is already the open one
the flag is dropped and a plain `-b` reuses that window. A failed launch falls back to
`shell.openExternal`.

## App-specific integration

- **Magimail**: Outbound links in `setWindowOpenHandler` and `will-navigate` in
  [`../magimail/overview.md`](../magimail/overview.md) unwrap redirectors and pass through
  `openExternalUrl` in `links.ts`. Zoom and Microsoft Teams meeting links are rewritten to native
  schemes and launched directly if the client is installed, falling back to the browser and
  account profile without the system dialog.
- **Magical**: Outbound links in event descriptions and tasks pass through `openExternalUrl` in
  `links.ts`. Magical also rewrites video conference links (Zoom and Microsoft Teams) and Todoist
  tasks and projects to native custom schemes; see
  [`../magical/conference-links.md`](../magical/conference-links.md).
