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

A link can fail in several ways, and the choice between a warning dialog and a line in the log is
made once, by `deepLinkFailureReport` in `@magic-apps/core`, rather than at each call site. The rule
turns on who asked:

| Origin            | Failure                               | Result                     |
| :---------------- | :------------------------------------ | :------------------------- |
| Outside the app   | Named a thread or event, did not open | Warning dialog             |
| Outside the app   | Named nothing this build serves       | Logged, dropped, no window |
| The app raised it | Any                                   | Logged                     |

**Outside the app** means the `open-url` event, a launch or second-instance argv, a `mailto:`, a
`webcal:` clicked in a browser, or a double-clicked `.ics`. **The app raised it** means the menu bar
popover, the sidebar, a notification or toolbar action, or the app's own fallback after something it
tried.

The reasoning is the two halves of the complaint this rule closes. A user who clicks a shared link
and sees nothing cannot tell a bug from a link that was never for them, and when that link named a
conversation or an event the app knows how to open, the app came forward and then did nothing, which
is indistinguishable from being broken. So that case, and only that case, is worth interrupting for.

A link that names nothing is logged instead, including one that does not parse and a route this
build does not serve. A custom URL scheme is a public surface: any page or mail client can launch
one, so a dialog here would be a window any buggy link generator could raise over the user's work. It
is also not the clicker's failure to fix, because the person who made the link is often not the
person clicking it. The same link leaves the app where the user left it: the window is raised only
once a route has matched, so nothing comes forward for a link that is about to be dropped.

An internal link logs because the user is already looking at the surface that asked. A dialog for a
stale cached event in the sidebar is noise over the thing they are using, and the sidebar entry
itself is the evidence the link was followed.

The tiers are keyed on a target as well as an origin, so a route that failed has one place to say
which it is: `reportLinkFailure` in Magimail and `CalendarService.reportLinkFailure` in Magical.
`openDeepLink` takes the origin, which is how the app tells a link from its own call. A named failure
drawn from an `eid` that does not decode is not a named failure at all: there is no event to tell the
user about, so it logs.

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

## Outbound links

Outbound links clicked inside email bodies, event descriptions and tasks are unwrapped via
`@magic-apps/core` to strip Google tracking prefixes, then opened in the chosen browser and account
profile. Magical rewrites Zoom, Teams and Todoist links to their desktop schemes. See
[`third-party-links.md`](third-party-links.md).
