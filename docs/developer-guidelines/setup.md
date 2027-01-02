# Setup

Building compiles TypeScript, a C++ N-API addon and Swift SPM packages, so you need all of the
following:

| Tool                           | Requirement                                     | Purpose                                                                                                                                                       |
| :----------------------------- | :---------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **macOS**                      | 14.0 or later, Apple silicon or Intel           | Both Swift packages declare `.macOS(.v14)` and the bundle sets `LSMinimumSystemVersion 14.0.0`.                                                               |
| **Node.js**                    | 22                                              | Runtime for build tools and the Electron host.                                                                                                                |
| **pnpm**                       | 11, the version in `packageManager` (`11.24.0`) | Workspace package manager.                                                                                                                                    |
| **Xcode / Command Line Tools** | CLT via `xcode-select --install`, or Xcode      | CLT provides `clang++` and `swift` for `pnpm run dev` and the Swift packages; the `.app` bundle's Share and widget extensions need full Xcode (`xcodebuild`). |
| **swiftformat**                | `brew install swiftformat`                      | Pre-commit hooks run it on every `*.swift` file.                                                                                                              |

## First run

```bash
git clone git@github.com:alxhslm/magic-apps.git
cd magic-apps
pnpm install
```

## Run in development mode

```bash
pnpm run dev
```

This builds `@magic-apps/core` and boots Magimail with Electron. It builds no native artefact, so the
toolbar, tray, settings window, widgets and notification authorization are unavailable; banners post
under Electron's identity. See [Build the native surfaces](#build-the-native-surfaces).

## Build the native surfaces

The settings window, the status item and the popover are SwiftUI in the dylib the addon links. Build
the dylib and the addon together:

```bash
pnpm --filter magimail run build:swift
# or, for the dylib alone: cd apps/magimail/native/addon && swift build -c release
```

`native/ui/build.sh` is separate and compiles only the String Catalog, because the views resolve their
strings against the app bundle. Widget reloads need an installed bundle, so under `pnpm run dev` they
are skipped. See [`../magimail/notifications.md`](../magimail/notifications.md).
