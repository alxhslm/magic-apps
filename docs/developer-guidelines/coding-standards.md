# Coding standards

## Stack and workspace

| Layer           | Technology                                                       |
| :-------------- | :--------------------------------------------------------------- |
| Runtime         | Electron 44 (Chromium + Node.js)                                 |
| Language        | TypeScript 5.7, strict mode                                      |
| Validation      | zod 4 (a schema defines the shape; the type is inferred from it) |
| Build           | tsup (ESM + CJS dual output, DTS generation)                     |
| Package manager | pnpm 11 with workspaces                                          |
| Tests           | Vitest                                                           |
| Lint / format   | ESLint 9 (typescript-eslint), Prettier                           |
| CI              | GitHub Actions (macOS runner)                                    |
| Packaging       | electron-builder (DMG, arm64)                                    |

```mermaid
graph TD
  subgraph "packages/"
    core["@magic-apps/core"]
  end

  subgraph "apps/"
    magimail["magimail (Electron app)"]
    magical["magical (Google Calendar client)"]
  end

  magimail --> core
  magical -.-> core
```

## Where code belongs

**`packages/core`** stays clean, reusable and free of direct DOM manipulation in host processes. It
imports nothing from the Electron main process and holds what both apps use unchanged:

- Page-level DOM primitives through `DOM_DRIVE_PREAMBLE` (`resolveOrdered`, `waitUntil` with
  `MutationObserver` quietness, `clickAndConfirm`, `findAction`), evaluated inside guest views.
- Session partition naming (`persist:magimail_<accountId>`), user agent normalisation, IPC protocol
  constants, theme definitions, and unread title regex parsers.
- Shared types, constants, CSS injection, session configuration and window option factories.

**`apps/`** owns everything that reaches Electron or the OS: window lifecycle (`BrowserWindow` /
`WebContentsView`), the AppKit toolbar bridge and Gmail DOM CSS injection.

## Decomposing code

A unit hides an implementation detail behind a boundary. A caller depends on what the unit does,
not on how: a driver hides the DOM or native call, a cache hides the ledger and file format, a
store hides persistence, and a service hides which account or driver it chose. If a caller or a
test has to know a private field, a module singleton or the shape of a file, the detail has leaked.

### One responsibility

Give each unit one responsibility: one piece of state, one boundary or one invariant. The calendar
cache, day ledger and task settle belong together because they answer one question about day
coverage. Splitting by line count or by method name gives more files without giving the reader
smaller ideas. Length is not the test; a second independent invariant is.

### Functions, state and drivers

Use one of three shapes:

- **A pure function** for logic that has an invariant and no state, such as calendar decoding,
  recurrence, a tray payload or the deep-link failure rule. It tests directly with no mocks.
- **A class** when state has to survive between calls and has a lifetime, such as the calendar
  cache, poll cadence, renderer pool or a store. The class owns that state, its methods maintain
  the invariant, and its constructor takes the boundaries.
- **A driver behind an interface** when the code reaches the DOM, the native addon, the filesystem
  or the network. Callers depend on the interface and tests pass a fake; the driver holds the
  implementation.

A class with no state is a namespace. A state machine spread across free functions with module
state is worse. Logic trapped inside a stateful class behind module mocks is usually a pure
function waiting to be extracted. Make required collaborators required parameters ahead of
optional ones, so forgetting one fails to compile.

### Composition

Prefer composition to inheritance. A coordinator holds its collaborators and takes them as
arguments: `CalendarService` holds `CalendarCache` and `PollCadence`, and `AccountsManager` holds
`RendererPool`. Inject every boundary at the construction site, including settings, accounts,
session, clock, timers and link openers. A test replaces the boundary, not the module around the
unit under test. Do not add an interface with one implementation unless it crosses a real boundary
or a test needs the seam; a wrapper that only forwards calls hides nothing.

### When to split

Split a unit when:

- A test needs a private member or a module mock to reach the behaviour.
- Two callers need the same state machine.
- An invariant has its own failure mode and can be tested apart from the orchestration.

Everything else is tidying. Move state out of the class rather than making the member public for
the test; the cast disappears because the state has an owner, not because the test can reach it.

### Share or duplicate

Share a rule when it has one correct answer and two copies can disagree. Poll cadence, the
busy-page probe, the deep-link failure policy and the thread-id rule are shared because a fix to
one copy has to change both. Duplicate when the contracts differ in shape or input, such as the
two tray payloads or each app's native stubs; merging those would force branches only one caller
uses. Share the mechanism and pass each app's values as options, as `PollCadence` takes its
intervals and backoff cap. When a copy cannot import the original, such as a script sent into a
page, serialise the rule from the original rather than restating it.

### Failure at boundaries

A missing file, an unknown account or a failed lookup throws or returns an explicit failure. Do
not invent a default to let the call continue; the fallback hides the fault until it shows up
somewhere else. Where a fallback is genuinely needed, choose it at the call site that can explain
it and log it.

## CSS injection

- Inject baseline layout and dark-mode styling through `session.webRequest` or
  `webContents.insertCSS` on `did-navigate`.
- Never wait for `dom-ready`. Injecting critical structural CSS that late gives an unstyled white
  flash.
- Scope every selector. Before hiding a Gmail header or sidebar, verify the child hierarchy or the
  container attributes. An unscoped selector hides the main navigation, Gemini panels or settings
  modals along with its target.

## Native macOS integration

The N-API addon is the one native mechanism, and its mechanics are in
[`../shared/process-model-and-ipc.md`](../shared/process-model-and-ipc.md). Two rules apply when you
edit it:

- Keep the Objective-C++ methods in `native/src/magimail_addon.mm` minimal and non-blocking, and
  dispatch user clicks through `ThreadSafeFunction`. The addon runs in-process on the main thread,
  because it attaches `NSToolbar` to the real `NSWindow*` and draws the Settings window and the
  status item there too.
- Format Swift files with `swiftformat` before committing.

## Code integrity

- Lint must pass. `pnpm lint` is a required check, and `no-explicit-any` and `no-unused-vars` are
  errors rather than warnings.
- Preserve existing comments, docstrings and architectural rationale when editing files.
- Do not delete the non-obvious request headers or partition arguments in `session.ts`.
- Never pin a browser version by hand. Derive it from `process.versions.chrome`, so the identity the
  sign-in flow checks cannot fall behind the engine running. If you add a value the headers state,
  check the JavaScript reports the same thing, or the page will not load.
