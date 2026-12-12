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

## App-specific schemes

- **Magimail**: [`../magimail/deep-links.md`](../magimail/deep-links.md) records the `magimail://` routes
  (`thread`, `inbox`, `search`, `compose`, `share`), the `googlegmail://` translation, and `mailto:`
  integration.
- **Magical**: [`../magical/deep-links.md`](../magical/deep-links.md) records the `magical://` routes
  (`event`, `date`, `search`, `create`, `open`, `subscribe`, `import`), the `googlecalendar://`
  translation, and the `webcal://` and `ical://` feed subscriptions.

## Google's own schemes

Both apps also claim the scheme Google's iOS app declares: `googlegmail://` in Magimail and
`googlecalendar://` in Magical, declared beside their own in `electron-builder.json` and claimed with
`setAsDefaultProtocolClient` at module load. That scheme is the only form that opens the native app on
a phone, so it is what a link shared from one carries; claiming it is what makes the link open the Mac
app rather than nothing at all.

`googleSchemeDeepLink` in `@magic-apps/core` reads each one as the app's own route before anything
else sees it, so the route tables in [`../magimail/deep-links.md`](../magimail/deep-links.md) and
[`../magical/deep-links.md`](../magical/deep-links.md) remain the only routes either app parses.

- Translation happens at every edge a link can arrive at: `open-url`, the `second-instance` argv, the
  launch argv, and `dispatchProtocolUrl`. It is idempotent, so a `magimail://` or `magical://` link
  passes through unchanged.
- A route the app does not recognise is dropped, rather than loaded as an arbitrary URL in an
  authenticated view.
- The shapes belong to Google and can change without notice. They are recorded per app, so a link that
  stops working is a change there rather than a defect here.
- A link on either scheme clicked inside one of the apps leaves through `openExternalUrl` to the system
  handler, which is the app itself.

The Google schemes carry navigation only. Triage, `popout`, `subscribe` and `import` have no
counterpart on either, which is why `magimail://` and `magical://` stay the automation surface. The one
exception is a compose link carrying fields, which translation sends to the popped-out compose because
nothing can fill Gmail's in-window box.

## Outbound links

Outbound links clicked inside email bodies, event descriptions and tasks are unwrapped via
`@magic-apps/core` to strip Google tracking prefixes, then opened in the chosen browser and account
profile. Magical rewrites Zoom, Teams and Todoist links to their desktop schemes. See
[`third-party-links.md`](third-party-links.md).
