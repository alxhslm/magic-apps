# Window and account-renderer lifecycle

Each app runs one main window and one `WebContentsView` per account, and both use the same `RendererPool` in `packages/core` to build, attach and release those views. Each app supplies only its own parts.

```mermaid
flowchart TD
    Window["BaseWindow: no renderer of its own"]
    Window --> CV["contentView"]
    CV --> On["WebContentsView, the account on screen"]
    CV -.->|"detached, ageing out"| Off["WebContentsView, an account off screen"]
    Pool["RendererPool"] -->|"builds, attaches, releases"| CV
    Route["routeAcrossWindow / openWindowForAction"] -->|"raises, or builds hidden"| Window
```

## Main window

`createMainWindowOptions` in `packages/core/src/window.ts` builds a hidden `BaseWindow` with `titleBarStyle: 'hiddenInset'` and sidebar vibrancy. It has no web engine of its own, so the shell starts no renderer where a `BrowserWindow` would.

Closing the window closes it in both apps; the app stays running in the menu bar and Dock. It does not hide to the menu bar tray, so closing releases the window and its account views.

Each account's page is a `WebContentsView` on that account's partition. Only the account on screen is attached, because a view is transparent until it paints. Both apps leave `backgroundThrottling` at its default, and that is deliberate. Turning it off is what leaves a view blank: `setBackgroundThrottling(false)` on a view whose window is hidden calls `RenderWidgetHostImpl::WasShown()` directly, bypassing the view, so `BrowserCompositorMac`/`DelegatedFrameHost` never embed the surface the renderer is submitting to ([#42378](https://github.com/electron/electron/issues/42378), fixed upstream in [#52844](https://github.com/electron/electron/pull/52844), regression-tested by `capturePage` rejecting with "Current display surface not available for capture"). The cost of the default is throttled timers in a view that is off screen or covered, which the pool only keeps for the five minutes before it releases them; the view on screen is never throttled.

## Account renderer lifetime

The pool builds a view when an account is first switched to. When an account leaves the screen it arms a timer for `inactiveAccountSuspendMinutes`, 5 minutes by default; switching back before it fires cancels the timer. When it fires, the pool remembers the view's URL, detaches the view, calls the app's `onRelease`, and closes the `WebContents`. That close is the only thing that returns renderer memory ([measurements](performance-optimisation.md#what-actually-reclaims-renderer-memory-measured)).

`SUSPEND_NEVER` (`0`, the Settings "Never") arms no timer. `suspendAllAccounts` releases every view; it runs on quit, and when the main window closes, so a closed window leaves no renderer per account behind and no timer to fire against a destroyed window.

Window-scoped `ipcMain` listeners follow the same lifetime as the views: the owner removes them in `dispose()` when the window closes, because `ipcMain` outlives the window and a listener left on it holds the closed manager and its stores. Channels registered once in `main.ts` are application-lifetime and stay registered.

The account on screen is spared the timer only while the window is visible, so a hidden or closed window holds no renderer. A window built hidden fires no `hide`, so the app calls `handleWindowHidden` itself.

Display changes can hide the main window without the app asking. When display events stop for 1 second, both apps show the window again if it was visible before the change. A hide the app requested itself, or hiding the app with Cmd+H, is left alone.

### When an account view stops presenting

A `WebContentsView` on macOS can occasionally stop presenting frames to its window while its underlying renderer process continues running and handling DOM actions. Calling `webContents.reload()` reuses the same `WebContents` and compositor pipeline, leaving the window blank.

Tearing down the dead `WebContents` and constructing a replacement through `RendererPool.rebuildView` (which removes the view with `rememberUrl: true` and calls `attachOnly`) rebuilds the view on a fresh compositor surface while preserving the route the user was on. Both apps call it (`reloadActiveView()` in Magimail, `reloadActive()` in Magical) from the Settings toggles that change Google's own layout and from the wake-from-sleep handler.

A reload request (Cmd+R or Reload in the View menu) rebuilds the whole window in both apps: `reloadCalendar` in `apps/magical/src/main.ts` and `reloadMailbox` in `apps/magimail/src/main.ts`. Rebuilding only the account view did not reliably recover a blank window, so the whole window is replaced instead. It costs a page load and a brief blink of the window. Both apps close the old window with `close()` rather than `destroy()`, so its `close` handlers still run.

Neither app watches for this in the background. Detecting it means capturing the view's compositor on a timer, about 17 MB of frame every ten seconds, and a wrong verdict rebuilds a window that was fine in a way that looks exactly like the fault; every other Electron app leaves it to the user, and so do these two. The repair is the reload request, and the diagnostics that make the next occurrence legible are logged instead: window shown and hidden, `child-process-gone`, and display changes ([logging.md](logging.md#crash-capture)).

A blank window with a page that paints is the other case, and no repair in the app reaches it, because the fault is then above the renderer in the window server. A fresh window that comes up blank is the signal to relaunch rather than reload.

## RendererPool and its spec

The pool owns the views, their timers, the remembered URL and the window's visibility. It touches no DOM and imports Electron for types only, so it lives in `packages/core`. A `RendererPoolSpec` supplies the eight things it cannot read:

| Spec member       | What the app supplies                                                           |
| :---------------- | :------------------------------------------------------------------------------ |
| `window`          | The window whose `contentView` the views attach to.                             |
| `accountFor`      | The account an id names, or undefined when it is not configured.                |
| `activeAccountId` | The account on screen, or undefined; a visible window spares it from the timer. |
| `createView`      | A view for an account that has none: partition, preload, `webPreferences`.      |
| `attach`          | Adds the view to the window, if it is not there already.                        |
| `detach`          | Takes the view off the window, if it is there.                                  |
| `onRelease`       | Releases what the app holds per view.                                           |
| `rememberUrl`     | The URL to remember for a released view, or undefined to remember none.         |

`rememberUrl` is the app's own policy. Magimail remembers a `https://mail.google.com` URL whole, query included. Magical drops the query from a Calendar URL, because its offline cache matches the exact URL and the date and view mode live in the path, and keeps an `accounts.google.com` URL whole, because the query names the service and where to continue to.

`onRelease` is where the app releases what it holds beyond the pool: the shared `InjectedCss` tracker drops the view's stylesheet key, and Magimail additionally forgets the account's unread report. Magical holds nothing else per view.

## The shared view shell and its stylesheet

Both apps build the same `WebContentsView`: the account's partition, the app's preload, `contextIsolation` on, `nodeIntegration` off, `sandbox: false`, `spellcheck` on and a transparent background, with the partition's Google session configured as part of the build. That shell lives in `createAccountView` in `packages/core/src/account-view.ts`; each app wraps it with its own URL, bounds and DOM wiring.

The `insertCSS` key that styles a view is tracked by `InjectedCss`, also in `account-view.ts`. Re-injecting replaces the previous sheet rather than stacking a second copy, and releasing a view drops the sheet with it. Each app passes its own composed CSS and its own logger.

## Account chrome and its stores

`AccountChrome` in `packages/core/src/account-chrome.ts` owns the parts of an account view that both apps do identically: the offline page and the URL it retries, the walk that injects the companion stylesheet into subframes, learning the signed-in address from the page, resolving which account a launch opens on, and the destroyed-window guard the pool's `detach` uses. It holds the failed URL per account that a reconnect reloads, and the set of accounts already asked for their address.

The app-specific parts arrive through `AccountChromeSpec`, as with the pool:

| Spec member              | What the app supplies                                                      |
| :----------------------- | :------------------------------------------------------------------------- |
| `window`                 | The window whose destruction makes detaching a view meaningless.           |
| `accounts`               | The app's account store, and how a learned address is saved back to it.    |
| `settings`               | The settings holding `lastActiveAccountId`.                                |
| `activeAccountId`        | The account on screen, or undefined; its failed load a reconnect retries.  |
| `viewFor`                | The view for an account, or undefined when it has none.                    |
| `appName`, `serviceName` | The names the offline page uses for what cannot reach what.                |
| `isDark`                 | Whether the app is painting dark, for the offline page's colours.          |
| `translate`              | The app's string translator for the offline page.                          |
| `signedInUrlPrefix`      | The prefix of the URL that is the signed-in page able to name the account. |
| `injectSubframeCss`      | Injects the app's stylesheet into one subframe.                            |
| `log`                    | The app's logger, so the chrome's lines keep that app's scope.             |

The chrome depends on two interfaces in `packages/core/src/stores.ts` rather than on store modules: `SettingsStore`, which reads settings and writes `lastActiveAccountId`, and `AccountStore`, whose accounts carry a branded `AccountId` and are saved back through the app. The interfaces declare only the members the chrome uses; each app keeps its own settings schema, account record, storage paths and migration rules. The account file is the one both apps already share, `accounts.json` in the App Group container.

## Account configuration and mailbox sources outlive the window

Each app's `main.ts` owns one `AccountStore` for the life of the process. It loads `accounts.json` once, is the only writer of that file, and announces additions, removals, updates and reorders. `AccountsManager` owns only the window's views and reads configuration from the store; it never reads the accounts file itself.

Hooks that must outlive the main window subscribe to the store once in `main.ts`, not to a window's manager. The decisions those hooks make live in each app's `account-surfaces.ts`. The Accounts menu row shape and switch helper live in `packages/core/src/account-menu.ts`; each app's `account-menu.ts` supplies only its Focus-disabled rule. That covers the menu bar, the Settings window's account list, Focus Filter pruning and the call that prunes the account-keyed caches. Removing an account clears its partition session there too, and Reset Session clears one directly from the Settings event, so either works with no main window and has the same effect as with one open. An Accounts menu click reads the configured accounts as they stand at the click rather than the list its rows were drawn from, because the menu is built before the click arrives: an account removed while the menu was open switches nothing and opens no window.

Magimail's mailbox sources and pollers are process-lifetime too. `MailboxSources` in `main.ts` owns one `HybridFeedSource` per configured account, the dock's arrival counts and each account's category state: whether an Inbox source answers for it and the tabs its page last showed. Each window's `AccountsManager` supplies the `MailboxWindowHost` callbacks (views, wake, held actions and the toolbar redraw) only while its window exists, so closing or rebuilding the window reuses the same source per account instead of starting another poller. It also tells the owner which account is on screen and whether the window is active, which is what decides the pollers' cadence and which Atom sub-feeds each one is told about. Background polling and notifications continue while the main window is closed, and removing an account stops its source and clears its persisted state even with no window. Magimail keeps its unread counts on the account records, so a window rebuilt from the dock starts from the current counts rather than re-reading the file. Count updates are runtime state and use the store without persisting or announcing a configuration change.

For account-list and unread changes reported by the window manager or mailbox sources, Magimail's state stays with the owner that reads it: `MailboxSources` owns each account's arrival count, category state, feed restriction flag and poll-log dedupe; `widget-cache.ts` owns the last good message list per account and writes the widget snapshot; `MenuBarManager` owns the tray; `dock.ts` owns the badge; and `settings.ts` clears the remembered active account when the account that named it goes. `account-surfaces.ts` coordinates an account change and the attention write: it prunes account-keyed state through those owners and the stored Focus, redraws the menu and Settings list, then asks the owners to publish tray, widgets and badge together from the focused accounts and their unread total, whether or not a window exists. It sums that total itself, from the store and the open window, so a caller asks for a publish and never passes a number in. Arrival counts move only the badge, so `MailboxSources` reports them separately and the surface publisher writes the badge alone, rather than re-reading the message lists the widget snapshot is built from.

A report has to carry one change, not two. The accounts-changed redraw publishes the attention surfaces as well as the menu and the Settings list, so the manager announces a switch or a Focus change through that callback alone: reporting the unread total beside it wrote the tray, the widget cache and the badge twice.

Magical keeps its account state and one writer per surface with the owner that uses it: `MenuBarManager` writes the tray and widget cache together, `SidebarManager` writes the companion sidebar, `CalendarService` owns calendar lifecycle plus per-account read health and sign-in state, `settings.ts` owns account-keyed settings cleanup and the remembered active account, and the shared `clearAccountPartition` in `packages/core/src/session.ts` clears a removed account's session. `account-surfaces.ts` calls those owners directly and coordinates removal order; the open window is passed with each change rather than held as a hook. A Focus change goes through `CalendarService.applyFocusFilter`, whose pending-invitation callback also redraws the toolbar and menu bar, so `account-surfaces.ts` does not report the same change to those surfaces a second time.

`eslint.config.mjs` enforces the exported writers: only each app's `account-surfaces.ts` may import `updateDockBadge`, Magimail's may also import `refreshWidgetCacheSnapshot`, `calculateAggregateUnread` and call `updateTrayData`, Magimail's `main.ts` may import `refreshDockBadge` to repaint the badge when its mode changes, Magical's `main.ts` may import `writeWidgetCache` to pass into `MenuBarManager`, and only `dock.ts` touches Electron's dock. The rules cover those exported imports and calls; they do not police method calls on owners passed in by reference.

Two rules the chrome settles for both apps. Each subframe's injection is started independently and its rejection swallowed, because a frame can navigate away between the event and the call and the walk must still reach its siblings. A reconnect reloads only the active account's failed URL, logs the redacted URL, and logs a reload that fails; the remembered URL is cleared when the page navigates to something that loaded, with a `data:` navigation left alone because that is the offline page itself, and when the reconnect reload starts.

## Routing an action across the window boundary

An action can arrive with no window to serve it, because a banner outlives the window that scheduled it. `routeAcrossWindow` in `packages/core/src/window-route.ts` runs exactly one of three paths:

```mermaid
flowchart TD
    A["An action arrives"] --> B{"A window is open?"}
    B -->|yes| C["The window's own stack runs it"]
    B -->|no| D["The direct write runs, with no view"]
    D -->|"ok, or busy"| E["Done. No renderer was built"]
    D -->|failed| F["A window is built in the background and drives the page"]
```

1. `window`, while a window is open.
2. `direct`, the write that needs no view, when there is none.
3. `openWindow`, only when `direct` returns `failed`, which builds a window in the background to drive the page.

`WindowRoute` is generic over the outcome union. Magimail's is `ok | failed`; Magical's adds `busy` for an action an open editor is holding. Only `failed` is shared, so it is the only verdict the module names.

`openWindowForAction` takes a `WindowActionTarget` (`getWindow`, `createWindow`, `focusApp`, `getManager`), because core cannot read an app's window or manager handle. `show: false` builds the window hidden, for an action that drives a page; the default raises it, for one that asks to look.

## Waking a suspended account for an action

A released account has no view, so `wakeForAction` builds one, points it at the remembered URL or the app's `loginUrl`, waits for the page, and returns it with a `release` the caller must call. A view that already had a page is awaited through `waitForReady` instead.

The view is attached for the length of the action through `attachForAction`, because a background account has no parent and a zero-sized viewport renders no control the action can find. Magical's DOM driver asks its host for an on-screen account around an RSVP, delete or task completion, because Calendar's event panel needs animation frames that a hidden page does not run; the host restores the previous account and window state. See [`../magical/actions.md`](../magical/actions.md#waking-a-sleeping-account). `release` detaches it and re-arms its timer, except for the account on screen in a visible window, whose lifetime belongs to the switch and visibility rules.
