# Testing

## Unit tests

TypeScript tests run with **Vitest**; the Swift helpers and the RPC transport run with **SwiftPM
(`swift test`)**.

- Tests never make real network calls or start a Google login flow.
- Stub a process boundary with a shared factory rather than a hand-rolled copy. Each factory
  returns the whole mocked module with every member a spy, so a test overrides only what its
  scenario touches and reaches the spies through the mocked module with `vi.mocked`. Import the
  factory inside the `vi.mock` factory, which is the hoisting-safe way to call it.
  - **Electron**: `makeElectronStub` and `makeWebContentsStub` from
    `packages/core/tests/stubs.ts`, re-exported by each app's `tests/native-stubs.ts`. The stub
    models Electron's own behaviour where production code reacts to it: `BaseWindow` and
    `BrowserWindow` are one class, `showInactive()` fires `show`, and `fromPartition` returns the
    same session for the same partition. A view or window registry (`__all`, `__lastCreated`) and
    a `handlers` map on anything eventful stand in for the hoisted arrays and callback maps the
    copies each grew. `makeWebContents` describes the page a suite drives.
  - **Logger**: `makeLoggerStub` for `@magic-apps/core/logger`, and for `packages/core`'s own
    `src/logger.js`, with the logger members a test asserts on passed as `{ logger: { info } }`.
  - **Native boundary**: `makeAddonStub` for `native-addon.js`, `makeHelperStub` for
    `swift-helper.js` and `makeWidgetsStub` for `native-widgets.js`, in
    `apps/<app>/tests/native-stubs.ts`.

  The Electron and logger stubs live in `packages/core/tests/stubs.ts` rather than in each app
  because their shape is identical across the packages, and three copies of one stub drift the
  way the 56 copies it replaced did. A member added to a stub is added once, for every suite.

- Run these before opening a pull request:

```bash
pnpm run test
pnpm run typecheck
(cd packages/swift-rpc && swift test)
(cd packages/swift-brand && swift test)
(cd packages/swift-ui && swift test)
(cd apps/magical/swift && swift test)
(cd apps/magimail/swift && swift test)
```

## Native views

A change to a view the helpers draw — the popover, a widget header, the settings window — is checked
by rendering it, not by launching the app. `tools/shots` builds the real `MagicalHelperLib` and
`MagimailHelperLib` views into an `NSHostingView`, draws them with `cacheDisplay` and writes a PNG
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
