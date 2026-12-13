# Deep link routing

Both Magimail and Magical register custom macOS URL schemes (`magimail://` and `magical://`) so native
extensions (WidgetKit, Share Sheet) and external macOS tools (Raycast, Alfred, Apple Shortcuts, Focus
Filters, terminal scripts) can trigger actions and navigate directly.

## Protocol registration and launch lifecycle

Electron and macOS communicate custom URL schemes via the `open-url` event on `app`. Because an external
deep link can trigger the application from a cold launch (when the app process is closed), registration
timing determines whether a launching link is handled or silently dropped.

```mermaid
sequenceDiagram
    participant OS as macOS Launch Services
    participant Main as Electron Main
    participant Svc as Services & Window

    OS->>Main: Launch process + fire 'open-url'
    Note over Main: Early app.on('open-url') before whenReady
    Main->>Main: Buffer URL in pendingProtocolUrl
    Main->>Main: app.whenReady()
    Main->>Svc: Initialize AccountsManager, window & service
    Main->>Svc: dispatchProtocolUrl(pendingProtocolUrl)
```

### The three lifecycle invariants

1. **Early registration before `whenReady`**: `app.setAsDefaultProtocolClient(scheme)` and `app.on('open-url')`
   must both run at module load time before `app.whenReady()`. macOS fires `open-url` during initial process
   bootstrapping; if the listener is deferred to `whenReady()`, the event has already fired and is lost.
2. **Cold-launch buffering**: If an `open-url` event arrives before `AccountsManager`, the window, or the
   background services exist, the raw URL is stored in memory (`pendingProtocolUrl` / `pendingMailtoUrl`).
   Once `whenReady()` has created the window and initialized account partitions, the pending URL is
   replayed. Both apps then stop buffering once their launch pass has completed — Magical once its
   `CalendarService` exists, Magimail on an explicit flag — so a link arriving with the window closed is
   dispatched rather than waiting for a cold launch that already happened. Magimail's triage links need
   no window at all: they take the direct `/sync/` write first and build one in the background only when
   that cannot land ([`../magimail/actions.md`](../magimail/actions.md)).
3. **Second-instance hand-off**: On macOS, a link opened against an existing instance may arrive either via
   `open-url` or forwarded via `second-instance` `argv`. Both apps inspect `argv` in `app.on('second-instance')`
   and route matching URLs to `dispatchProtocolUrl`.

### Cold-launch account selection

The launch picks the account before the account manager builds its first view. Both apps read the
`?account=...` the launch URL names (accepting either the internal account id or the account's verified
email address) and pass it in as the initial account; a launch without one restores the last active account
from `lastActiveAccountId` in `settings.json`, written on window close and on quit. An id or email that
no longer names an account falls through to the first account.

## Focus and triage semantics

A deep link can be either an inspection request (looking at a thread, event, day, or search results) or a
background triage command (marking an email read/archived, replying to an invite, deleting an event):

- **Inspection requests**: Bring the application forward (`mainWindow.show()`, `mainWindow.focus()`,
  `app.focus({ steal: true })`) and navigate the requested account's view.
- **Popped-out inspection requests**: A link carrying `popout=1` is still an inspection request, but
  it raises and focuses the window it created rather than the account's view. The view's current
  route is left alone.
- **Triage actions**: Execute against the target account view without raising or focusing the window.
  Magimail tries the direct write first, so a triage link can land with no window built at all and only
  reach for a background one when the write cannot. External automations (such as a shortcut batch-triaging
  morning alerts or a script archiving notifications) can operate without disrupting what the user is
  currently working on.

A triage that arrives with no window runs through `routeAcrossWindow`, `WindowRoute` and
`openWindowForAction`. The mechanism is in
[`window-lifecycle.md`'s Routing an action across the window boundary](window-lifecycle.md#routing-an-action-across-the-window-boundary).

## When a failed link shows a dialog and when it logs

`deepLinkFailureReport` in `@magic-apps/core` chooses once, rather than at each call site:

| Failure                                   | Result |
| :---------------------------------------- | :----- |
| Named a thread or event, and did not open | Dialog |
| Named nothing the app can act on          | Log    |

A dialog for the first row, because the user asked for something specific and got nothing, which is
indistinguishable from the app being broken.

A log line for a link that does not parse, names a route the build does not serve, or names an id the
app could not have issued. Nothing there is something a user can act on.

A link that routes successfully and then fails inside the page is not this rule's business. Gmail and
Calendar render their own "not found" for an id they do not hold, so a second warning would repeat a
message the user is already reading.

Each app has one `reportLinkFailure` that the failures run through. An invalid `eid` names no event,
so it logs.

An internal caller reaches `openDeepLink` in-process, so no window appears for a failure it raises
itself: the menu bar popover and the sidebar show the dialog and leave the app where it is.

## App-specific schemes

- **Magimail**: [`../magimail/deep-links.md`](../magimail/deep-links.md) records the `magimail://` routes
  (`thread`, `inbox`, `search`, `compose`, `share`), the `googlegmail://` conversion, and `mailto:`
  integration.
- **Magical**: [`../magical/deep-links.md`](../magical/deep-links.md) records the `magical://` routes
  (`event`, `date`, `search`, `create`, `open`, `subscribe`, `import`), the `googlecalendar://`
  conversion, and the `webcal://` and `ical://` feed subscriptions.

## Google's own schemes

Both apps claim the scheme Google's iOS app declares, `googlegmail://` in Magimail and
`googlecalendar://` in Magical, so one link works on a phone and on the Mac. A link on those schemes
opens the native app on iOS; nothing else on macOS answers them, so the claim is what makes the same
link open our app here.

A Google scheme carries navigation only: open a conversation, open a date, open an event, open a
compose form. `magimail://` and `magical://` carry the rest, including triage, `popout`, search,
`subscribe` and `import`, but only on the Mac. So reach for a Google scheme when the link has to work
on a phone and on the Mac, and for the app's own scheme when it has to do more than open something.

The claim is declared beside each app's own scheme in `electron-builder.json` and made with
`setAsDefaultProtocolClient` at module load. `googleSchemeDeepLink` in `@magic-apps/core` converts
the link onto the app's own route before anything else sees it, so the route tables in
[`../magimail/deep-links.md`](../magimail/deep-links.md) and
[`../magical/deep-links.md`](../magical/deep-links.md) remain the only routes either app parses.

Conversion happens wherever a link can arrive, which is four places: the macOS `open-url` event, the
argv of a second launch, the argv of the first launch, and `dispatchProtocolUrl`. It is idempotent, so
a `magimail://` or `magical://` link passes through unchanged.

A link on a Google scheme that names a route we do not know is dropped and logged, with nothing
shown to the user. Dropping it is also what keeps the link from being loaded as an arbitrary URL
inside a signed-in view.

Google owns these shapes and can change them without telling us. The conversion lives in one
function, so a link that stops working points at Google's page rather than at our routes.

A link on either scheme clicked inside one of our apps leaves through `openExternalUrl` to the
system handler. That handler is the same app, so the link arrives back as a `magimail://` or
`magical://` one.

## What a share hands out

Both apps' File > Share menus emit Google's schemes, not ours. A link that leaves the machine has to
open on the recipient's phone, and `magimail://` and `magical://` name this Mac alone. Our own
schemes stay the local and automation surface, where a link can carry an action Google's forms
have no way to express.

| App      | Share Link                                     | Copy Web Link                         | Copy App Link                       |
| :------- | :--------------------------------------------- | :------------------------------------ | :---------------------------------- |
| Magimail | `googlegmail://conversation/?conversationID=…` | `mail.google.com/mail/#inbox/…`       | `magimail://thread/<id>?account=…`  |
| Magical  | `googlecalendar://event?eid=…`                 | `www.google.com/calendar/event?eid=…` | `magical://event?account=&eid=&at=` |

Each app offers all three, because the right form depends on who receives the link rather than on a
setting. The scheme form is what the share picker is handed, since a recipient with either app
installed is the case worth defaulting to. The https form is the fallback for someone with neither,
and it opens Google's own app through its universal link on an iPhone.
Copy App Link is for the person at this Mac: it is the only way to obtain a `magimail://` or
`magical://` link at all, and the `eid`, `at` and thread reference those links are built from are not
shown anywhere on screen. Without it, a Shortcut or a Raycast command has to be written by
reverse-engineering an id out of a web address.

The two Google emitters live in `@magic-apps/core` beside the inbound converters, so a link emitted
there is parsed by the same file that parses one received from a phone. `magimailThreadLink` is the
third, and it is Magimail's own router that reads it rather than that file. `googleCalendarEventLink`
needs only the `eid`. `googleGmailConversationLink` needs the thread as a number, which is why
Magimail reads the canonical reference from the thread heading rather than from its own URL: Gmail's
hash carries a legacy hex id or an opaque one depending on the route. An id that cannot become a
number falls back to the https link, because an id iOS cannot parse is worth less than a plain
address.

## Outbound links

Outbound links clicked inside email bodies, event descriptions and tasks are unwrapped via
`@magic-apps/core` to strip Google tracking prefixes, then opened in the chosen browser and account
profile. Magical rewrites Zoom, Teams and Todoist links to their desktop schemes. See
[`third-party-links.md`](third-party-links.md).
