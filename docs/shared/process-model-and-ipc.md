# Process model and IPC

Both apps run the same shape. One Electron main process orchestrates, draws every native surface and
runs the network pollers; OS-hosted extensions, which nothing can call into, are reached through
files, URL schemes and notifications. The Google Workspace pages run in Chromium renderers, isolated
one per account.

## Process shape

```mermaid
flowchart TD
    subgraph Main["Electron main process (Node / TypeScript)"]
        Orchestration["Window, session and routing"]
        Pollers["Network pollers"]
        AddonBridge["Native addon bridge"]
    end

    subgraph Renderers["Chromium renderer processes"]
        Views["WebContentsView per account partition"]
    end

    subgraph Addon["Native N-API addon (in-process)"]
        Cocoa["Cocoa window and toolbar"]
        Tray["Menu bar status item and popover"]
        SettingsWin["Settings window"]
        Drag["Share picker and synthesised drag"]
        WidgetReload["WidgetKit timeline reloads"]
    end

    subgraph Ext["App extensions (OS-hosted .appex)"]
        Share["Share extension"]
        Widgets["WidgetKit extension"]
        Intents["App Intents extension"]
    end

    Main -->|"WebContentsView API"| Views
    Main <-->|"N-API callbacks"| Addon
    Share -->|"URL scheme through LaunchServices"| Main
    Widgets -->|"App Group snapshot file"| Main
    Intents -->|"distributed notification and state file"| Addon
```

## Process roles

| Process            | Runtime                           | Role                                                                                               | Lifetime                                                                                                |
| :----------------- | :-------------------------------- | :------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------ |
| Electron main      | Node.js / Electron                | Orchestration, window management, session storage, routing, network pollers                        | The application                                                                                         |
| Chromium renderers | Chromium / V8                     | Isolated views for the Google Workspace pages                                                      | Per partition, [released once the account has been idle](window-lifecycle.md#account-renderer-lifetime) |
| Native N-API addon | Objective-C++ / C / Swift         | Cocoa window and toolbar, status item and popover, Settings window, share picker, synthesised drag | In-process with main                                                                                    |
| Share extension    | Swift app extension               | The system Share Sheet target                                                                      | Ephemeral, OS-managed                                                                                   |
| Widget extension   | SwiftUI / WidgetKit               | Desktop and Notification Centre widgets                                                            | Ephemeral, `chronod`-managed                                                                            |
| App Intents        | Swift / AppIntents / ExtensionKit | Focus Filters and their account pickers                                                            | Ephemeral, `linkd`-managed                                                                              |

Not every app ships every extension; the shape is shared, the set is not.

## Native surfaces drawn in the app process

The Settings window, the status item and its popover are SwiftUI over AppKit, hosted by the Swift
dylib the N-API addon links. They are the app's own windows and items, so they outlive the main
window and a quit addressed to the application reaches the only process there is. The Focus filter is
main's, and the surfaces are told what it silences; see [`focus-filters.md`](focus-filters.md).

Each surface posts its actions over an `EventTransport`, which encodes the same `{ method, params }`
line it once wrote to a pipe and hands it to the addon, which calls back into JavaScript. The line
format survives because the JavaScript side takes one `(method, params)` pair per surface either way,
and because a test can assert what a controller raised without a running addon. Tray methods are
`tray.*`; the Settings window posts `settings.changed` and the `account.*` actions its tabs raise.

Nothing blocks Electron's main thread. The Settings window is ordered front and returns; no surface
runs `NSApp.run()`, and the only nested loops are the two `NSAlert.runModal()` confirmations, which
keep processing events while they are up. The cost of the arrangement is that a Swift fault takes the
app down rather than one window, and that SwiftUI drawing shares a thread with the Node event loop.
Renderers are unaffected either way, because they are separate processes.

## Reaching an app extension

An `.appex` runs in a sandbox of its own, launched by the system when it decides to. There is no pipe
to it and no call back, so every channel is one of three:

- **A file the extension reads.** The widget extensions render from a snapshot the app leaves in the
  App Group container, because `chronod` can launch them long after the poll that produced the data.
- **A URL scheme through LaunchServices.** The Share extension and deep links arrive as a custom
  scheme the app registers, and main handles them in `open-url`.
- **A distributed notification carrying a name only.** A sandboxed process cannot deliver a
  `userInfo` payload, so the notification says which file changed and the state lives in the file.
  An App Intents extension writes its decision, then posts the notification the app is watching. Node
  cannot observe that centre, so the observer lives in the addon's Swift dylib and calls back into
  JavaScript.

## Extension mechanics both apps share

The three channels above are how the app and an extension reach each other. What follows is the
machinery behind them, all of it shared by every `.appex` in the project.

### App Group container

The widget snapshot, the focus state and each extension's log live in an App Group container the app
and its extensions are entitled for:

```plain text
~/Library/Group Containers/<TEAM_ID>.group.com.alexhaslam.<app>/
```

Resolving the path goes through the native addon, because only
`containerURL(forSecurityApplicationGroupIdentifier:)` makes `containermanagerd` create and bless a
directory a sandboxed extension can open. A `mkdir` from Node produces one the extension cannot open.
The extension resolves the same container the same way.

That call carries no bundle-identity requirement, unlike the WidgetKit reload below: it reads the
code signature's entitlements and team prefix, not `CFBundleExecutable`, and it lives in the addon
only because Node cannot make the call.

**Neither side names the group.** Its team prefix is fixed when the app is signed, and only the
certificate knows it. The app reads `com.apple.security.application-groups` back out of its own
signature through `SecCodeCopySigningInformation`; each extension reads the identifier its `build.sh`
stamped into `Info.plist` as `AppGroupIdentifier`, resolved from the same certificate. A constant in
the source would be right for one team and wrong for every other, and wrong quietly: the container
fails to resolve. A build that resolves no team gets no entitlement, because the entitlement
generator drops the group rather than leaving it dangling, and no container: the app writes no
snapshot and every widget renders its placeholder.

App Groups need no provisioning profile and so no Developer Program enrolment; see
[`building-and-signing.md`](building-and-signing.md).

### A WidgetKit reload belongs to the Electron main process

`WidgetCenter` asks macOS `chronod` _which_ widgets to reload, and `chronod` uses Apple's internal
`BaseBoard` framework to check that the caller's process executable matches `CFBundleExecutable` in
the bundle's `Info.plist`. A child process in `Contents/MacOS` shares the app's bundle ID and still
fails that check: BaseBoard logs `Resolved bundle path does not match executable` and `chronod`
rejects the reload with `ChronoCoreErrorDomain` code 10.

Only the Electron main process matches `CFBundleExecutable`, so the call goes through the native
addon. When the host app is idle, a 15-minute policy on the widget's timeline refreshes it anyway.

### Focus state shares the App Group

The App Intents extension and the app both reach `accounts.json` and `focus-filter.json` through the
same App Group container that holds the widget snapshot and the logs. The extension holds only
`app-sandbox` and the group; the app carries the group entitlement.

A build with no group, such as an ad-hoc build or one signed without a team, falls back to
Application Support for `accounts.json` and `focus-filter.json`. The extension does not load in that
case, so nothing writes focus state there.

### Extension build number

`stamp_bundle_version` in `tools/signing.sh` writes both numbers into every `.appex`.
`CFBundleShortVersionString` is the build version supplied by `scripts/build-app.sh`: the release
version, or `<package version>-dev+<short commit>` for a local build. `CFBundleVersion` is the build
number, defaulting to seconds since the epoch. macOS decides an extension bundle has changed by
the build number, so `chronod` re-reads a widget descriptor only when it moves. The marketing version
moves once per release and is shared by every build in between, so a rebuild with the same build
number keeps the old descriptor: the widget loses its configuration intent and every reload fails
with `CHSErrorDomain 1103`, and a rebuilt App Intents extension answers from the old binary. The clock
is enough because a build number only has to differ and stay monotonic. A stale extension process
that survives an install is killed with `pkill -f <App>AppIntents`.

### A packaged build in a worktree can serve instead of the installed app

A packaged build left in a git worktree's `release/` directory registers the same bundle identifier
as the installed app, and macOS may launch that copy's extension instead. Every reinstall to
`/Applications` then goes to a bundle nothing uses.

It hides well. Both copies carry the same bundle identifier and read the same state file, so the
picker lists the right accounts and follows a rename immediately, which reads as proof that the
installed app is being used. Only what the two builds disagree about, anything you just changed, fails
to appear. `pgrep -af <App>AppIntents` prints the path the extension was launched from; if it points
anywhere but `/Applications`, the stray copy has to be unregistered and its `.app` name taken away so
LaunchServices stops resolving to it.

## Fault tolerance

- **A renderer or child process dies.** `render-process-gone` and `child-process-gone` are recorded;
  nothing else captures them, and a dead renderer otherwise leaves a blank pane.
- **The machine sleeps.** Pollers pause on `powerMonitor` suspend and refresh on resume, so a wake
  does not wait out the normal interval.

Failures are written to `~/Library/Logs/<AppName>/main.log`; see [`logging.md`](logging.md) for what
is recorded and what is redacted out.
