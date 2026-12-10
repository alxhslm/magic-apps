# `HelperRPC`

The event format Magimail's and Magical's in-process Swift surfaces raise their actions
with, and the bridges that hand them to the N-API addon. Five files, no app-specific
content:

- `Protocol.swift` — `RPCEvent` and the `AnyCodable` used to carry arbitrary JSON payloads.
- `EventTransport.swift` — encodes one event as a `{ method, params }` line and writes it to
  the writer it was given.
- `EventBridge.swift` — decodes that line and calls the addon's C callback, one slot per
  surface, so the status item's actions cannot reach the Settings window's handler.
- `FocusNotificationBridge.swift` — watches the distributed notification the App Intents
  extension posts, which Node cannot observe.
- `HelperLog.swift` — `LEVEL|Category|message` to stderr, mirrored to OSLog, and handed to a sink
  the addon installs so the lines reach `main.log`.

The line format is kept even though no process boundary remains: the JavaScript side takes
one `(method, params)` pair per surface either way, and a test can assert what a controller
raised without a running addon.

## Using it

SwiftPM path dependency, from an app's `swift/Package.swift`:

```swift
.package(path: "../../../packages/swift-rpc")
```

then `import HelperRPC` in any file that names `EventTransport` or `RPCEvent`. There
is no re-export from the app's own library target, deliberately — `@_exported` is an
underscored attribute, and an explicit import in the handful of files that need one is
cheaper than depending on it.

## What does not belong here

Anything that knows what the messages _mean_. The method names, the settings model, the
windows and the menu bar all stay in their app's own library — this package knows only
how to turn an event into a callback.

It is not a node package and has no `package.json`, so pnpm's `packages/*` workspace
glob skips it.
