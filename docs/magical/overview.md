# Architecture overview

Magical is a native macOS menu bar and desktop client for Google Calendar. This file maps how the
pieces fit; [`README.md`](README.md) indexes the pages that go deeper into each subsystem.

## Stack and workspace

The runtime, build tooling and workspace layout are shared with Magimail and live in
[`../developer-guidelines/coding-standards.md`'s Stack and workspace](../developer-guidelines/coding-standards.md#stack-and-workspace).

## System overview

Magical runs the shared process shape: Electron main orchestrates, posts notifications and draws
every native surface, a C++ N-API addon reaches the window, settings, menu bar, Dock tile and sidebar
from inside Electron, and the OS-hosted extensions are reached through files and notifications.
Google Calendar runs in a Chromium renderer, one per account partition. The shared mechanism is in
[`../shared/process-model-and-ipc.md`](../shared/process-model-and-ipc.md).

```mermaid
flowchart TD
    subgraph Main["Electron main process"]
        Orchestration["Window, layout and routing"]
        Pollers["Calendar and Tasks pollers"]
        Notify["Notification banners"]
        AddonBridge["Native addon bridge"]
    end

    subgraph Renderers["Chromium renderer processes"]
        Views["WebContentsView per calendar account partition"]
    end

    subgraph Addon["Native N-API addon (in-process)"]
        Cocoa["Cocoa window and NSToolbar"]
        Tray["Menu bar status item and popover"]
        DockTile["NSDockTile date icon"]
        Sidebar["Native companion sidebar (SwiftUI)"]
        SettingsWin["Settings window"]
    end

    subgraph Ext["App extensions (OS-hosted .appex)"]
        Widgets["MagicalWidgets.appex"]
        Intents["MagicalAppIntents.appex"]
    end

    Main -->|"WebContentsView API"| Views
    Main <-->|"N-API callbacks"| Addon
    Widgets -->|"App Group snapshot file"| Main
    Intents -->|"distributed notification and state file"| Addon
```

Magical imports the shared infrastructure from [`@magic-apps/core`](../../packages/core): the Chrome
identity, session partition configuration, `BaseWindow` options and encrypted local cache files. See
[`../shared/sessions-and-security.md`](../shared/sessions-and-security.md).

Each account view is a `WebContentsView` on its own `persist:magical_<id>` partition, hosted by the
window in [Window and views](#window-and-views).

## Window and views

Magical uses one `BaseWindow` with `titleBarStyle: 'hiddenInset'`, `sidebar` vibrancy and a
1320x850 default size, hosting one `WebContentsView` per account. `BrowserWindow` was rejected
because it allocates a renderer process that is never displayed.

Google Calendar's top bar needs at least 1211px on Workspace accounts. The calendar view is held at a
minimum of 980px, so the window minimum is 1320px with the companion sidebar visible and 980px with
it hidden, preventing the top bar from clipping or scrolling horizontally.

Views are offset vertically by `TOOLBAR_HEIGHT` (52px) so Google Calendar's banner does not collide
with the traffic lights. With `hiddenInset`, the traffic lights draw over the window frame; the inset
area also holds the native toolbar (see [Native toolbar](#native-toolbar)).

Accounts are created late and released after `inactiveAccountSuspendMinutes`, through the shared
pool in [`../shared/window-lifecycle.md`](../shared/window-lifecycle.md). Account configuration
belongs to the process-wide `AccountStore` in `main.ts`, so closing the window releases the views
while the accounts, menu bar hooks and cached calendars keep their configuration. Magical supplies
the remembered Calendar URL and the calendar surfaces released with a view; see
[`calendar-sync.md`](calendar-sync.md#suspending-an-inactive-account).

**A view speaks only for its own account.** No renderer channel in Magical carries an account id:
the account a message acts on is the one whose view sent it, resolved from `event.sender` through
`getAccountIdForWebContentsId` or the same match against the window's views, never read out of the
payload. So the calendar list, the editor request, the panel event, the view mode, the span and the
grid scroll a page reports land on the account whose partition that view runs in, and a renderer
cannot report for another account.

Only one instance may run, because Chromium requires an exclusive filesystem lock on partition cookie
jars and LevelDB databases. A second instance that reads an active partition fails with silent `LOCK`
errors.

A network load failure shows the offline page from `@magic-apps/core`, not Chromium's `net::` error
page. Calendar's own offline service worker matches exact URLs, so a resumed URL drops its query and
keeps the path that names the date and mode. See
[`calendar-sync.md`](calendar-sync.md#suspending-an-inactive-account) and
[`../shared/window-lifecycle.md`](../shared/window-lifecycle.md).

## Sessions and browser identity

Each account uses an isolated Chromium partition named `persist:magical_<id>`, configured through
`configureGoogleSession` from `@magic-apps/core`. The two apps use different prefixes,
`persist:magical_` and `persist:magimail_`, so they never collide on the same profile database lock.
Shared details are in [`../shared/sessions-and-security.md`](../shared/sessions-and-security.md).

`configureGoogleSession` sets the request headers, but the page also reads
`navigator.userAgentData`. `calendar-preload.ts` applies the same identity in the main world through
`contextBridge.executeInMainWorld`, so the headers and the in-page properties agree and Google does
not reject the session as an unsupported browser.

## Calendar and Tasks view modes

Google Calendar is a single-page app. The grid lives under `/calendar/u/<n>/r` and full-screen Google
Tasks under `/calendar/u/<n>/r/tasks`, reached client-side. `AccountsManager` reads the mode from the
route on `did-navigate` and `did-navigate-in-page`, bounded at `/r/tasks` so `/r/tasksomething` cannot
match, and records it per account so a switch restores that account's mode. A suspended account
re-derives its mode from the URL it resumes on.

`onModeChanged` fires only for the account on screen. The toolbar dims `< Today >` and Search in
Tasks mode and re-enables them on the grid; switching accounts re-applies the arriving account's
mode. Actions route back to the calendar root when they need a grid control the Tasks canvas lacks;
see [`actions.md`](actions.md).

## Keeping accounts on the same date

The toolbar's date-lock button (`lock.open` off, `lock.fill` on) keeps loaded accounts in step for
the current run. It is ephemeral and starts off on every launch. While it is on, moving the active
account routes every other loaded account to the same timeframe and date, preserving each account's
route prefix. Switching accounts moves the others to the arriving account's date too. Only the
active account drives the lock, from its URL and its report, so a background catch-up cannot drag
the active account back. Accounts in Tasks, search or an editor are left alone because they have no
dated grid.

An account with an unsaved draft is skipped and catches up on the next move. Rapid moves coalesce to
the latest route, so a background account jumps to the newest date instead of replaying intermediate
periods. An unloaded account stays unloaded and opens on the locked date when first shown.

Weekly views can show the same seven dates only when accounts share Google's Start of the week
setting. Turning the lock on while loaded accounts disagree shows a warning explaining the offset.

## Native toolbar

The mechanism and rules every toolbar item follows are in
[`../shared/native-ui.md`](../shared/native-ui.md). Magical's items are:

- **`accounts`**: multi-account segmented switcher.
- **`navGroup`**: Previous, Today and Next, dispatched into the page as DOM clicks.
- **`dateLock`**: keeps loaded accounts on the same date; see
  [Keeping accounts on the same date](#keeping-accounts-on-the-same-date).
- **`invites`**: invitations awaiting a reply, with Accept, Maybe, Decline and Open per entry. See
  [`rsvp.md`](rsvp.md).
- **`addTask`**: New Task button, creating a task where the user is.
- **`addEvent`**: New Event button, opening Calendar's event composer.
- **`search`**: optional native search field, expanding Google search on submit.
- **`share`**: shares a link to the event on screen. See [`actions.md`](actions.md).
- **`toggleSidebar`**: opens and closes the companion sidebar.

The switcher segments show account colour dots, focus dimming, authentication warnings and an
arrival dot for invitations awaiting a reply.

## Companion sidebar

The native companion sidebar is an AppKit and SwiftUI surface anchored to the right edge of the
window. It mirrors Google Calendar's active timeframe, folds via `NSAnimationContext` and toggles with
`Cmd+\`. What each view shows is in [`sidebar.md`](sidebar.md).

## Menu bar

The status item and popover run in the app process inside the native dylib; the shared mechanism is
in [`../shared/menu-bar.md`](../shared/menu-bar.md). Magical's title modes, countdown, mini-month and
agenda are in [`menu-bar.md`](menu-bar.md), and the actions and tray RPCs are in
[`actions.md`](actions.md).

## Styling and theming

The anti-FOUC mechanism, semantic-selector rule and theming model are shared and in
[`../shared/design.md`](../shared/design.md). Magical's own choices:

- `calendar-css.ts` injects through `webContents.insertCSS()` on `did-navigate`, before layout and
  first paint, so Google's chrome never flashes unstyled.
- **Hide app sidebar** matches the Google rail's `data-keeps-details-open` hook, scoped with
  `:not(:has(iframe))` so loaded panels such as Google Maps remain visible. Matching that hook
  avoids tying the rule to English text or taking the left drawer's calendar list with it.
- **Hide Tasks tab** hides the top-right Calendar/Tasks switcher, reached through its Task button's
  locale-mapped label because the switcher has no authored hook. The companion rail's own tablist is
  left untouched; enabling the setting while Tasks is on screen routes back to the calendar.
- Dark and light follow CSS `prefers-color-scheme`, driven by `nativeTheme.themeSource` without a
  reload or inversion filter on the Calendar page.
- Companion rail panels that paint light despite `prefers-color-scheme: dark` are inverted as one
  surface; the Tasks panel is excluded because it already paints dark. The full-screen Tasks embed
  receives its own subframe sheet, clearing its background layers while keeping the task card solid.
- Turning vibrancy off removes transparency from both the CSS and the window, with an opaque
  `#1b1b1b` or `#f8fafd` background.

## Navigation rules

`links.ts` allows internal navigation only for `calendar.google.com`, `accounts.google.com` and
`myaccount.google.com`. `setWindowOpenHandler` and `will-navigate` send external links through
`openExternalUrl`, respecting the chosen browser and account profile, falling back to macOS.

Trackpad swipes and horizontal wheel move a day, week or month through the same semantic DOM clicks
as `navGroup`. Month view treats a vertical wheel as previous or next month, so the preload stops that
wheel before Calendar's listener sees it; horizontal wheel still moves through time. Mouse side
buttons navigate history rather than periods, because Calendar manages popups, search and settings
through `popstate`. The input table is in [`../shared/native-ui.md`](../shared/native-ui.md).

## Dynamic Dock tile

Magical draws today's date onto the macOS Dock tile with `NSDockTile` rather than static images. The
drawing, midnight rollover, resume handling and RSVP badge are in [`dock-icon.md`](dock-icon.md).

## Calendar wire protocol decoder

Magical decodes Google Calendar's internal `POST /calendar/u/<index>/sync.prefetcheventrange` stream.
The wire format, XSSI guard, unauthenticated-response check and pinned-index rules are in
[`calendar-wire-format.md`](calendar-wire-format.md). A pinned index holding a non-date throws,
because the alert engine depends on the decoder.

## Settings window

The Settings window is SwiftUI in the dylib the addon links, so it is an `NSWindow` of the app's own:
it outlives the main window, appears in the app's menu bar and closes with the app. The menu bar
palette, banners, widget reloads, Focus filter and default claims share the same process.

- The main process pushes the full state on every open; the window holds only the last push.
- Edits return as events over the addon's settings callback.
- It adds no Dock icon, because there is no second process to give one to.
- A launch with no accounts opens it on Accounts. The toolbar's accounts slot also carries Add
  Account.

## Removing app data

Three actions take data back, each scoped where the user can see it:

- **Reset Session…** in Settings → Accounts signs the selected account out and clears its cookies and
  storage. The account and settings stay. It works with the main window closed too.
- **Remove Account…** deletes the account record, clears its Chromium partition data and cache on the
  next launch's orphan sweep, and purges its cached events, alert suppression and delivered banners
  from the cache and alert log. Other accounts and global settings stay.
- **Remove All App Data and Quit…** removes everything the install wrote, including its `~/Library`
  files, then quits. The target list, deferred deletion and what survives are in
  [`../shared/sessions-and-security.md`'s Removing an app](../shared/sessions-and-security.md#removing-an-app).
