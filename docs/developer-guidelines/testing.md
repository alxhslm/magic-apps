# Testing

## Unit tests

TypeScript tests run with **Vitest**; the Swift packages and the event transport run with **SwiftPM
(`swift test`)**.

- Tests under `apps/<app>/tests/` mirror `src/`: a module in `src/lib/`, `src/preload/` or
  `src/main/owners/accounts/` has its test in the same folder under `tests/`. Cross-cutting contract
  tests live in `tests/contracts/`. Run the folder for the part you changed, for example
  `pnpm exec vitest run apps/magimail/tests/main/owners/mailbox`.
- Tests never make real network calls or start a Google login flow.
- Stub a process boundary with a shared factory rather than a hand-rolled copy. Each factory
  returns the whole mocked module: every member a suite reaches for is a spy, and the rest are the
  values or classes production code tolerates. A test overrides only what its scenario touches and
  reaches the spies through the mocked module with `vi.mocked`. Import the factory inside the
  `vi.mock` factory, which is the hoisting-safe way to call it.
  - **Electron**: `makeElectronStub` and `makeWebContentsStub` from
    `packages/core/tests/stubs.ts`, reached as `@magic-apps/core/testing` and re-exported by each
    app's `tests/native-stubs.ts`. That subpath is the source file rather than a build output, so
    it is there for tests and never enters `dist`. The stub
    models Electron's own behaviour where production code reacts to it: `BaseWindow` and
    `BrowserWindow` are one class, `showInactive()` fires `show`, `hide()` fires `hide`, a `once`
    listener runs once, and `fromPartition` returns the same session for the same partition. What
    a suite would otherwise hoist comes from the stub instead: constructed views and windows are
    its `__all` registry (and the last one `__lastCreated`), a webContents' per-event handlers are
    its `handlers` map, and the same events are fired with `_trigger`. Windows keep one handler per
    event in the class-level `__handlers`, which is what `emitWindowEvent`-style helpers read.
    `makeWebContents` describes the page a suite drives, and `onViewCreated` the next view.
  - **Logger**: `makeLoggerStub` for `@magic-apps/core/logger`, and for `packages/core`'s own
    `src/logger.js`, with the logger members a test asserts on passed as `{ logger: { info } }`.
  - **Native boundary**: `makeAddonStub` for `native-addon.js` and `makeWidgetsStub` for
    `native-widgets.js`, in `apps/<app>/tests/native-stubs.ts`.

  The Electron and logger stubs live in `packages/core/tests/stubs.ts` rather than in each app
  because their shape is identical across the packages, and three copies of one stub drift the
  way the 56 copies it replaced did. A member added to a stub is added once, for every suite.

  Each package's `tsconfig.json` includes `src/**/*` and `tests/**/*`, so `pnpm typecheck` checks
  both in one program. Tests are ESM under Vitest, so `tests/package.json` marks the directory
  `"type": "module"`; that is what lets `tsc` accept top-level `await` and `import.meta` there
  without changing how the app itself builds. The `@magic-apps/core/testing` subpath is ESM-only
  for the same reason.

- Run these before opening a pull request:

```bash
pnpm run test
pnpm run typecheck
(cd packages/swift-rpc && swift test)
(cd packages/swift-brand && swift test)
(cd packages/swift-ui && swift test)
(cd apps/magical/native/ui && swift test)
(cd apps/magimail/native/ui && swift test)
```

## Native views

A change to a view the dylib draws; the popover, a widget header, the settings window; is checked by
rendering it, not by launching the app. `tools/shots` builds the real `MagicalSwift` and
`MagimailSwift` views into an `NSHostingView`, draws them with `cacheDisplay` and writes a PNG
per composition:

```bash
swift run --package-path tools/shots shots /tmp/shots-after
```

It takes the output directory as its only argument, so the same command run before and after a change
gives two sets of images to compare, and `magick compare -metric AE` or a plain hash says whether a
surface moved. Freeze `now` in `tools/shots/Sources/shots/main.swift` first: the fixtures and the
relative-time labels are built against the wall clock, so otherwise they redraw differently between
the two runs and the difference you are looking for is one region among many.

## Pre-commit hooks

Husky and `lint-staged` run on every `git commit`:

- `eslint --fix` and `prettier --write` on staged TypeScript and JavaScript.
- `prettier --write` on JSON, Markdown and CSS.
- `swiftformat` on staged Swift files.
