# Logging and diagnostics

Without a log, every bug report from a stranger arrives as "it stopped working" and every diagnosis
is a guess. The log earns its place in a report by holding what a diagnosis needs, and stays safe to
attach by holding nothing private.

## Where the log lives

`electron-log` v5 writes `~/Library/Logs/<AppName>/main.log`, in a directory named after the app, so
Magimail and Magical never share a file. A hand-rolled writer would re-solve rotation, levels and
transports for no gain.

The file is `main.log`, not `app.log`, because it names the _process_. That matters once other
processes write their own files beside it: a directory of per-process logs reads coherently, an
`app.log` sitting among them would not.

Application Support is the wrong home for it, because the app deletes what is kept there. **Remove
All App Data and Quit…** in the app menu removes the whole directory, and **Reset Session…** and
**Remove Account…** in Settings → Accounts, the first thing a confused tester is told to try, clear
an account's cookies and storage. A log kept under Application Support would go with them, taking the
evidence away exactly when that log was about to be useful. Three smaller reasons point the same way:

- `~/Library/Logs/<App>` is where Console.app looks, so a tester who cannot navigate Finder can still
  find it by name.
- Application Support is data you back up. Logs are disposable, and 10MB of rolling archives should
  not ride along in every Time Machine snapshot or migrate to a new Mac.
- It is `electron-log`'s own macOS default, so there is no `resolvePathFn` to maintain.

The logger rotates at 10MB into dated archives kept for 7 days. `electron-log` rotates on size alone
and keeps one `.old`, which cannot answer "which day?".

## What gets logged

Levels carry meaning. A packaged build keeps `info` and above in the file.

| Level   | Means                                                                   |
| :------ | :---------------------------------------------------------------------- |
| `error` | Something failed that the user will notice: a crash, an unreadable file |
| `warn`  | Degraded but working: a missing binary, a taken shortcut, a retry       |
| `info`  | Lifecycle worth reconstructing afterwards: startup, dispatch            |

Renderer console output is not captured: the hosted web app logs continuously and would bury
everything else within a minute.

The first line of every run is the startup banner: app version, Electron, Chromium, Node, and the
macOS version, build and architecture. It exists because "works on my machine" is usually one of
those, and no reporter thinks to mention them. The macOS **build** is there because Apple ships more
than one under a single version string, so two reporters both on "15.6.1" can be on different systems.
It is read from `/System/Library/CoreServices/SystemVersion.plist`; nothing in Node or Electron
exposes it, and `sw_vers` would mean spawning a process at launch. A local build's version names its
commit, such as `0.0.0-dev+a1b2c3d`, so a log does not have to guess which build produced it.

A second line follows on `whenReady`: the resolved appearance, the theme source the user chose,
whether high contrast is on, and the primary display's size and scale factor. Appearance and scale are
what the vibrancy and toolbar defects depend on, and a reporter describing one never says which mode
they were in or whether the screen was Retina. It cannot go in the banner, because `screen` throws
before the app is ready and the banner has to stay first, so that a startup failure has the versions
above it.

### Crash capture

`electron-log`'s handler covers `uncaughtException` and unhandled rejections in Main, with
`showDialog: false`; the log entry is what matters, and a modal loses the window the user was working
in. It does not cover a **child** process dying, and in a project this shape most processes are
children. `crash-handlers.ts` adds `render-process-gone` and `child-process-gone`. These are the
failures nothing else records: a dead renderer leaves a blank pane, a dead GPU process leaves the
window rendering wrong, and neither writes anything anywhere else.

The same module records `display-added`, `display-removed` and `display-metrics-changed`. A window
that stops presenting leaves no trace of its own, and moving between displays or changing a
resolution is one of the few things that can cause it, so the record is what dates the next
occurrence against the rest of the log. Those listeners are registered on ready, because `screen`
throws before the app is ready and the module loads before then.

`Display added` and `Display removed` name the display by id and whether it is internal or external.
`Display metrics changed` adds the changed metric names and the main window's visibility, minimised
and focused state, the display its bounds fall on, and `reason` when hidden: `system` for a hide the
app did not request, `user` for Cmd+H, or a named reason such as `panel-action` when the app hid it
itself. `Main
window shown` and `Main window hidden` carry the window state and its display id.

`display-metrics-changed` fires hundreds of times while a display settles, so a burst logs its first
event and its last, with a count and how long it spanned. A lone event keeps the single line.
`workArea`-only changes (from Dock or menu bar animations) are logged at `debug` rather than `info`.

After a display event settles for 1 second, both apps show their main window again if it was visible
before the event and was hidden by the system, restoring focus only if it had focus before. A hide
the app requested is left alone, because it was deliberate, and so is an app hidden with Cmd+H.

A `clean-exit` reason is logged at `info`. Ordinary teardown must not read as a crash, or the level
stops meaning anything.

A hosted crash reporter such as Sentry is not wired up: it adds a network dependency and a privacy
story for a volume that does not exist yet, and can be revisited after launch.

## Redaction

The log is written to be attached to a bug report, so it leaves the machine. Nothing that identifies
a person, or the content of their mail, may be in it.

**Two layers, because either alone fails open.** A transform-only design leaks the moment someone
adds a call site; a call-site-only design leaks the moment someone forgets.

1. **`redactUrl` at the call site.** Structural, not pattern-matched. A `mailto:` carries the
   recipient in its path and the subject and body in its query, so the whole thing becomes
   `mailto:<redacted>`. Other URLs keep scheme, host and path, which answers "which protocol fired, at
   what route", and lose the query and fragment entirely.
2. **The transport transform.** Prepended to `transports.file.transforms` so it sees raw arguments
   rather than a formatted line. It replaces email addresses with `<email>` and the user's home
   directory with `~`, walking arrays, plain objects and `Error`s. Errors are rebuilt rather than
   mutated: the caller may still rethrow the original.

### What is deliberately **not** redacted

Over-redaction produces a log that is private and useless. Account **index**, partition name, error
codes, HTTP statuses, counts and timings all stay; they are the diagnosis.

The test for a field is: _does it identify a person, or the content of their mail?_
`persist:account-1` passes. `taylor@example.com` does not. A filename does not either, which is why the
share handler logs an extension and a byte count instead of a basename.

`packages/core/tests/redact.test.ts` holds a corpus of realistic records drawn from the real call
sites, asserting no address and no home path survives. That test is the one that must never regress:
everything else in the logger can break and produce a bad log, but a regression there produces a
leaked one.

## Swift side

Four things log here, each through its own channel:

- **The native surfaces**, through `AppLog`, which lands in `main.log`.
- **Magimail's N-API addon**, which writes to OSLog. Magical's writes nothing.
- **The three `.appex` bundles**, which write a file in the App Group container and mirror it to OSLog.
- **`packages/swift-native`**, which logs nothing at all, so an AppKit toolbar fault leaves no trace.

### Native surfaces: stderr, Unified Logging and the app's log file

`AppLog` in `packages/swift-rpc` writes a line three ways.

- **To the app's log file**, through a sink the addon installs. The dylib exports
  `app_log_set_sink`; the addon's `setLogSink` hands it a bridge that forwards the level, category
  and message to Electron over a `ThreadSafeFunction`, and `wireAppLog` in `packages/core` sends
  each line to the logger the app builds for that category, `createLogger(category)`. A `Tray` line
  arrives in `~/Library/Logs/<AppName>/main.log` beside the TypeScript ones.
- **To stderr**, as `LEVEL|Category|message`. In this process that is Electron's own stderr, so it is
  a dev-run convenience and reaches no file in a packaged build. The marker stays because a dylib's
  stderr interleaves with Electron's own output, where a bare message would lose its level.
- **To Apple's Unified Logging**, under the app's bundle identifier and the diagnostic category. This
  is the mirror that works before the addon has wired the sink, and the one to watch live in
  Console.app or `log stream`:

```bash
log stream --predicate 'subsystem == "com.alexhaslam.magimail"'
log stream --predicate 'subsystem == "com.alexhaslam.magical"'
```

The subsystem is each app's bundle identifier, so the two predicates are not interchangeable. A run
from `npx electron .` reads `Bundle.main` as `com.github.Electron` and matches neither, so watch a
development run in the terminal or in `main.log` instead.

The bridge hands each line to the event loop rather than blocking on it, because the same thread
draws AppKit. The queue is unbounded, so a stalled loop delays a line rather than dropping it.

The sink is closed on quit, because a line raised after the environment is torn down would otherwise
call into a handle that no longer exists. `closeLogSink` stops the dylib queueing first, then releases
the queue, which still delivers what is already in it; a mutex in the addon covers the moment the
handle is released. Both apps call it on `will-quit`, after the tray teardown, whose last line is
queued by then. The teardown waits for the main actor instead of hopping to it, because a hop would
queue its line after the sink had closed. A line produced after the close goes to stderr and Unified
Logging only.

### N-API addon: in-process

`magimail_addon.mm` runs inside Electron Main, so there is no pipe to tap. It logs to OSLog instead,
under the subsystem `com.alexhaslam.magimail` and its own category `NativeToolbar`, and writes no file
of its own; `log stream --predicate 'category == "NativeToolbar"'` follows it live. Every call site is
on the drag-and-drop path: which view was picked to accept a drop, what `draggingEntered` returned, and
whether `performDragOperation` succeeded.

The addon also carries the dylib's own lines into `main.log` through `setLogSink`; its own `os_log`
calls stay on OSLog.

### Extensions: App Group files and OSLog, folded into reveal logs

The three `.appex` bundles are OS-hosted and sandboxed. They **cannot** write directly to
`~/Library/Logs/Magimail/`, but all three share the App Group container:

- **Each extension logs twice.** It appends a structured line to `<groupContainer>/logs/<name>.log`,
  and mirrors the same diagnostic to
  `os.Logger(subsystem: "com.alexhaslam.magimail", category: <name>)`, so Console.app and `log stream`
  can watch it live. Each extension keeps its own file, because several sandboxed writers on one file
  have no way to coordinate.
- **Disk writes go to a background queue.** WidgetKit holds the Widgets extension to a strict
  execution budget for a snapshot, and blocking on disk inside it risks having the process killed.
  Every log file write is dispatched onto a background serial queue (`qos: .utility`), so the snapshot
  or timeline call returns immediately.
- **What each extension records:**
  - `share-extension.log`: attachment loading, staging, URL dispatch and error descriptions.
  - `widgets-extension.log`: container resolution, missing cache files, cache load statistics, and the
    exact `DecodingError` breakdown when the JSON is corrupt or does not match.
  - `app-intents-extension.log`: Focus Filter parameter changes, `focus-filter.json` state writes and
    distributed notification posts.
- **Redaction.** Dynamic `OSLog` values are marked `.public`, or the system log shows `<private>` where
  the value should be. File writes replace email addresses with `<email>`, rewrite the user's home
  directory to `~`, scrub URL query parameters, and record only a file's extension and size and a
  text's character count.
- **Main folds them into the logs folder.** The App Group container is readable by the unsandboxed
  Main process, so Main copies every `<groupContainer>/logs/*.log` into `~/Library/Logs/Magimail/` on
  startup, when it handles a deep link, and whenever **Help → Reveal Logs in Finder** is clicked.
  Finder then opens on one folder holding `main.log` and the extension logs together, ready to attach.
  **Remove All App Data and Quit…**, on its own above Quit in the app menu, is the other end of that
  folder: it takes the whole install, logs included, once the app has quit; see
  [`sessions-and-security.md`'s Removing an app](sessions-and-security.md#removing-an-app).

Magical folds in the same way, from its own App Group: its widgets extension writes
`widgets-extension.log` and its `MagicalAppIntents.appex` writes `app-intents-extension.log` into
`<groupContainer>/logs/`, and Main copies both across on startup and on **Help → Reveal Logs in
Finder**. The App Intents extension mirrors to
`os.Logger(subsystem: "com.alexhaslam.magical", category: "AppIntents")` and records the filter's
parameters, the `focus-filter.json` write, and the distributed notification it posts afterwards.

## Diagnostic bundle collection

Both apps provide a one-click action to assemble and share a complete, redacted diagnostic bundle.
Users can trigger collection through **Help → Collect Diagnostics…** or from **Settings → Advanced →
Diagnostics → Collect Diagnostics…**.

```mermaid
graph TD
    Trigger["Help Menu or Settings"] --> Collector["collectDiagnosticBundle()"]
    Collector --> Sync["syncExtensionLogs()"]
    Collector --> Redact["Redaction pass: logs & state"]
    Collector --> Bundle["diagnostics.json + diagnostics.md"]
    Collector --> Zip["/usr/bin/ditto zip creation"]
    Zip --> Dialog["Interactive sheet: Reveal / Email / GitHub"]
```

### What the bundle contains

The bundle creates a timestamped zip archive in `~/Downloads` (`<AppName>-Diagnostics-YYYYMMDD-HHmmss.zip`)
holding:

1. **`diagnostics.json`**: structured machine-readable snapshot containing:
   - macOS version, product build number, Darwin kernel release and architecture.
   - Electron, Chromium, Node.js and Swift compiler versions.
   - Display counts, primary resolution, scale factor, appearance (dark or light), and high-contrast status.
   - Hardware metrics: total RAM, free RAM, process memory usage (RSS, heap), and system/process uptime.
   - Application state: account count and active account index.
2. **`diagnostics.md`**: human-readable summary of the above facts, accompanied by a privacy statement.
3. **Application and extension logs**: live `main.log`, dated log rotations, and synced extension logs
   (`share-extension.log`, `widgets-extension.log`, `app-intents-extension.log`).

### Privacy and redaction guarantee

Every log file in the bundle passes through a secondary redaction pass at collection time:

- Email addresses are replaced with `<email>`.
- Personal user home directories are truncated to `~`.
- URL query parameters and authorization tokens are removed.
- Passwords, cookies, session tokens and email bodies are never collected.

### Sharing workflow

Once assembled, the app presents an interactive dialog offering:

- **Reveal in Finder**: highlights the `.zip` archive in Finder.
- **Copy System Info**: copies the plain-text environment summary to the macOS clipboard.
- **Report on GitHub…**: opens GitHub with a new issue pre-filled with the bug report structure, environment summary, and archive instructions, and reveals the archive in Finder.
- **Email to Support…**: opens a `mailto:support@macmagic.app` draft with the system summary pre-filled in the message body and reveals the archive in Finder for attachment.
- **Done**: closes the dialog while leaving the archive saved in `~/Downloads`.

## Adding a call site

```ts
import { createLogger, redactUrl } from '@magic-apps/core/logger';

const log = createLogger('Share');

log.info('Handling share URL:', redactUrl(url));
```

The scope is the subsystem name and renders as `(Share)` in the line, so it does **not** belong in
the message too. Import from `@magic-apps/core/logger`, never the barrel: the logger pulls in Electron,
and `@magic-apps/core` is loaded in plain Node contexts where that fails.

Code inside `packages/core` cannot import the logger for the same reason. Those modules take an
injected `LogSink` (`NativeToolbarManager`) and fall back to `console`, which is what a
test sees.
