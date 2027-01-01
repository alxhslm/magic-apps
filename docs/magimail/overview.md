# Architecture overview

Magimail is a native macOS desktop client for Gmail. This page maps the tree on `main` and says how
the pieces fit; [`README.md`](README.md) indexes the pages that go deeper into each subsystem.

## Stack and workspace

The runtime, build tooling and workspace layout are true of both apps and live in
[`../developer-guidelines/coding-standards.md`'s Stack and workspace](../developer-guidelines/coding-standards.md#stack-and-workspace).

## System overview

Magimail runs the shared process shape: an Electron main process orchestrates, posts notifications and
draws every native surface, a C++ N-API addon reaches the window, the menu bar and the settings window
from inside Electron, and the OS-hosted extensions are reached through files, URL schemes and
notifications. Gmail itself
runs in a Chromium renderer, one per account partition. The shared mechanism is in
[`../shared/process-model-and-ipc.md`](../shared/process-model-and-ipc.md).

```mermaid
flowchart TD
    subgraph Main["Electron main process"]
        Orchestration["Window, session and routing"]
        Pollers["Mailbox pollers"]
        Notify["Notification banners"]
        AddonBridge["Native addon bridge"]
    end

    subgraph Renderers["Chromium renderer processes"]
        Views["WebContentsView per Gmail account partition"]
    end

    subgraph Addon["Native N-API addon (in-process)"]
        Cocoa["Cocoa window and NSToolbar"]
        SettingsWin["Settings window"]
        Drag["Share picker and synthesised drag"]
        WidgetReload["WidgetKit timeline reloads"]
    end

    subgraph Ext["App extensions (OS-hosted .appex)"]
        Share["MagimailShare.appex"]
        Widgets["MagimailWidgets.appex"]
        Intents["MagimailAppIntents.appex"]
    end

    Main -->|"WebContentsView API"| Views
    Main <-->|"N-API callbacks"| Addon
    Share -->|"magimail://share URL scheme"| Main
    Widgets -->|"App Group snapshot file"| Main
    Intents -->|"distributed notification and state file"| Addon
```

Each account view is a `WebContentsView` on its own `persist:magimail_<id>` partition, stacked in
one `BaseWindow`; see [Window and views](#window-and-views).

## Window and views

The main window is a `BaseWindow` with a native Swift toolbar and several child `WebContentsView`
instances stacked by z-order. A `BaseWindow` carries no hidden renderer of its own, which saves
about 100MB against a `BrowserWindow`:

```mermaid
graph TD
  subgraph "BaseWindow (1280x850, vibrancy: sidebar)"
    direction TB
    toolbar["Native NSToolbar (unified style)<br/>SF Symbols, NSSegmentedControl account switcher"]
    acc1["Account 1 WebContentsView<br/>persist:magimail_account_1<br/>mail.google.com"]
    acc2["Account 2 WebContentsView<br/>persist:magimail_account_2<br/>mail.google.com"]
  end

  toolbar ~~~ acc1
  toolbar ~~~ acc2

  subgraph "Separate windows"
    compose["Compose BrowserWindow<br/>720x770, vibrancy: under-window"]
    thread["Thread BrowserWindow<br/>900x780, vibrancy: under-window"]
  end
```

Only the active account view is attached; others are detached but keep their session and unread
state. The configured accounts and their live unread counts live in the process-wide
`AccountStore` in `main.ts`, not in the window's `AccountsManager`. The mailbox sources and their
Atom pollers, together with the dock's arrival counts, live in the process-lifetime
`MailboxSources` owner in `main.ts`; the window's manager supplies the `MailboxWindowHost`
callbacks (views, wake, held actions and the toolbar redraw) dynamically while it exists. The
owner also keeps whether each account has an Inbox source for its categories, so a rebuilt window
polls with what the last one knew. See
[`../shared/window-lifecycle.md`](../shared/window-lifecycle.md#account-configuration-and-mailbox-sources-outlive-the-window). There is no drag `WebContentsView`: the `NSToolbar` sits over the titlebar and consumes those
events itself, so AppKit drags the window from the toolbar's empty space.

The menu bar popover is a native `NSPopover` created by the addon inside the app process, not an
Electron window; see [`process-model-and-ipc.md`](process-model-and-ipc.md).

## Sessions and browser identity

Each account gets its own Chromium session partition, named `persist:magimail_<accountId>` by
`account-store.ts`, where the id is the app's own random `account_<uuid>`. Cookies, storage and auth
state are fully isolated. The shared session configuration and browser identity are in
[`../shared/sessions-and-security.md`](../shared/sessions-and-security.md).

## Native toolbar

The toolbar's mechanism, and the rules every native toolbar item follows, are in
[`../shared/native-ui.md`](../shared/native-ui.md). Magimail's default layout holds a native
`NSSegmentedControl` account switcher, a Pop-out New Message button (`Cmd+Shift+N`), Share, and
Print. It sets `allowsUserCustomization = true`, so you can add the triage (Archive, Trash,
Toggle Read), reply actions and search through `View → Customize Toolbar...` or by right-clicking
empty toolbar space.

## Navigating

A two-finger swipe on the trackpad moves through Gmail's history, as it does in Safari or Chrome, and so
do the mouse's side buttons. Gmail pushes a history entry as you move between the mailbox and a thread,
so Back returns you to where you were; when a thread or settings view has no prior history (such as a
deep-linked message or cold start), Back falls back to returning to the mailbox list. The mouse's horizontal
wheel is left alone: a wheel notch is a scroll rather than a gesture.

The View menu's Back (`Cmd-[`) and Forward (`Cmd-]`) do the same, and grey out when there is nowhere to
go. The mechanism, and which inputs each app answers, are in
[`../shared/native-ui.md`](../shared/native-ui.md), _Back and forward input_.

## Menu bar

The status item and its popover run in the app process, drawn by the native dylib; the mechanism is in
[`../shared/menu-bar.md`](../shared/menu-bar.md). Magimail's glyph, list aging and SwiftUI
popover layout are in [`menu-bar.md`](menu-bar.md), and every row action is in
[`actions.md`](actions.md).

## Styling and theming

The vibrancy, transparency and CSS-injection mechanism is shared and in
[`../shared/design.md`](../shared/design.md); Magimail's dark-mode filter, and every selector it
exempts, is in [`dark-mode.md`](dark-mode.md).

Two details are Magimail's own:

- **Decoration panel divs** (`div.wl`, `.wq`, `.wp`, `.wo`, `.wn`) are hardcoded CSS selectors. They
  are Gmail's empty background-panel siblings and carry no semantic attributes to match on instead.
  The CSS fast path leaves no timing gap, so there is no structural JS fallback anchored to
  `div[role="navigation"]`.
- **Transparent background.** Toggling `transparentBackground` in settings calls
  `setVibrancy('sidebar')` / `setVibrancy(null)` on the `BaseWindow`. The CSS is the same either way,
  so transparency shows vibrancy when on and the window's opaque `#1b1b1b` or `#f8fafd` surface
  colour when off.

## Removing app data

Three actions take data back, and each sits where the scope it clears is visible.

- **Reset Session…** in **Settings → Accounts** signs the selected account out of Google and clears
  its cookies and storage. The account, its caches and the app's settings stay. It works with the
  main window closed too.
- **Remove Account…** beside it drops the selected account's record, clears the stored data and
  cache of its Chromium session, stops its mailbox source and deletes its persisted poller state,
  so no seen-message record outlives the mailbox it describes. That works with the main window
  closed too. Other accounts and the global settings stay.
- **Remove All App Data and Quit…**, on its own above Quit in the app menu, removes everything the
  install wrote and then quits. It is the only one of the three that leaves nothing behind, and the
  only cleanup that can run at all: macOS runs no code when a bundle is deleted and never clears its
  `~/Library` files. The target list, the deferred post-quit deletion and what survives are in
  [`../shared/sessions-and-security.md`'s Removing an app](../shared/sessions-and-security.md#removing-an-app).

Removing an account also drops it from the in-memory Focus Filter state, so the account switcher and
the Dock badge stop leaning on an id nothing can reach. `focus-filter.json` is left as it is: the App
Intents extension owns that file, and an account id it names that no longer exists is ignored there.
The removal immediately resets `lastActiveAccountId` in `settings.json` when the removed account was
active, and purges its stored unread count from `unread-counts.json`, its seen-id state from
`atom-state/`, and its delivered-banner record from `delivered-banners/`. The partition directory
itself stays until the next launch's `pruneOrphanPartitions` sweep (shared in `@magic-apps/core`'s `session`), rather than the removal, because
Chromium may still hold the files open. Startup also sweeps `atom-state/`, `unread-counts.json` and
`delivered-banners/` via `sweepOrphanedMailboxState`, and resets `lastActiveAccountId` if it
points to an unconfigured ID, deleting any state left behind by an interrupted removal or a crash.
A launch with no accounts opens Settings on the Accounts tab, since there is no inbox to draw. The
toolbar's accounts slot carries an Add Account button too, so closing Settings does not leave the
blank window with no way to add one.
