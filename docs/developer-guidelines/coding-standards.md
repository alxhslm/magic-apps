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

## App source layout

Each app's `src/` uses the same folders, and `eslint.config.mjs` enforces the boundaries between
them. Use this rule of thumb to choose a home for a module:

- **`src/main/owners/<resource>/`** holds a module that keeps mutable state whose lifetime
  outlives one call, or owns a persisted file, resource or preference with one writer. `main.ts`
  (or another single owner) constructs it; other modules take the instance or its type, and the
  resource's filename literal stays in the owner. If moving a file would move or duplicate state
  between calls, it belongs here; if it only performs an operation with values passed in, it does
  not. The resources are `accounts`, `settings`, `mailbox` or `calendar`, `tasks`, `menubar`,
  `dock` and `widgets`, plus the smaller owners `css-override`, `default-client`,
  `delivered-banners`, `focus-filter`, `theme` and `alerts`.
- **`src/lib/`** holds pure functions, shared types and data: no Electron (not even type-only), no
  Node built-ins, no filesystem, no timers and no imports from `main/` or `preload/`, not even
  type-only ones.
- **`src/preload/`** holds preload scripts and their helpers. A preload may import `lib/` and
  `@magic-apps/core`, and may use only `contextBridge`, `ipcRenderer` and `webFrame` from Electron.
- **`src/main/surfaces/`** coordinates owners through interfaces and owns no state of its own.
- **`src/main/windows/`** holds window and webview controllers plus one-off UI operations.
- **`src/main/actions/`** holds the webview action drivers: direct source writes first, page driving as fallback.
- **`src/main/native/`** wraps the addon and native surfaces.
- **`src/main/platform/`** holds stateless OS, protocol and filesystem adapters.
- **`src/main/logging/`** holds the log file plumbing: extension-log collection and the diagnostics
  bundle and dialog.
- **`src/main.ts`** is the composition root. It constructs the stateful owners and wires their
  callbacks. The main window is built with `BaseWindow`, never `BrowserWindow`.

Lint restricts value imports of the stateful classes (`AccountStore`, `MailboxSources` and
`AtomFeedPoller` in Magimail; `AccountStore`, `CalendarService`, `CalendarPoller` and
`CalendarCache` in Magical) to the module that constructs them; other modules take the instance or
import its type. The persisted filename and directory literals (`accounts.json`, `settings.json`,
`widget-cache.json` and `focus-filter.json` in both apps; `unread-counts.json`,
`default-client-preference.json`, `theme-preference.json` and the `delivered-banners` directory in
Magimail) may appear only in their owner.

Call the status item's owner `menubar`, not `tray`: the tray is the payload it draws.

## Decomposing code

Give each piece of code one job. Callers should ask for what they want, not how it works. Hide the
implementation detail behind the interface, including the state a class keeps between calls. For
example, a wrapper hides DOM selectors and native calls, a cache hides the ledger and file format, a
store hides the file, and a service hides which account or adapter it used, so callers deal with the
result instead of the mechanism. If a caller or a test has to know a private field, a module-level
singleton or the shape of a file, the detail has leaked out.

### One job

A piece of code owns one thing: one piece of state, one outside system to wrap, or one rule. A unit
that does two jobs is harder to name, test and change. For example, the calendar cache, day ledger
and task settle stay together because they all answer one question about which days are covered,
while splitting them by line count would only give more files.

### Functions, classes and wrappers

Use one of three shapes:

- **A plain function** for a rule that is the same every time and remembers nothing between calls.
  You test it directly, with no mocks. For example, calendar decoding, recurrence, a tray payload
  and the deep-link failure policy take input and return a result, so they are plain functions.
- **A class** for state that lasts across calls. The class owns that state, its methods keep it
  consistent, and its constructor takes what it needs from outside. For example, the calendar
  cache, poll cadence and renderer pool each carry state from one call to the next, so they are
  classes.
- **A wrapper behind an interface** for an outside system. Callers depend on the interface and
  tests pass a fake, while the wrapper holds the real calls. For example, the DOM, native addon,
  filesystem and network each sit behind a wrapper so the rest of the code does not call them
  directly.

Do not make a class just to hold functions. Do not spread a state machine across plain functions
with module-level variables either. Make each collaborator a required parameter, not an optional
one with a default, so forgetting to pass it is a type error.

### Composition

Use composition rather than inheritance to reuse code: hold the piece you need instead of
subclassing it. For example, `CalendarService` holds `CalendarCache` and `PollCadence`, and
`AccountsManager` holds `RendererPool`, so each piece can be replaced or tested on its own. Pass outside tools in when you
create the object. For example, settings, accounts, the Electron session, clocks, timers and link
openers arrive through the constructor, so a test can pass a fake instead of mocking the whole
module. Do not add an interface with one implementation unless a test or an outside system needs
it; a wrapper that only forwards calls hides nothing.

### When to split a class or module

Split a class or module when it holds two jobs that can fail separately: a test needs a private
field or a module mock to reach one of them, two callers need the same state flow, or one rule
inside it can fail and be tested without the rest. Move the fields, methods and file access for
that job into a new class or module, then pass it into the old one. Do not split because a file is
long or has many methods.

Split a function when it both makes a decision and reads a file, touches the DOM or changes state.
Move the decision into a plain function that returns the answer; leave the IO and state change in
the caller.

Leave code together when its parts change for the same reason and fail together. Everything else is
tidying.

### Share or duplicate

Share code when two copies of the same logic could drift, even if there are only two callers, or
when more than two callers need it. For example, poll cadence, the busy-page probe, the deep-link
failure policy and the thread-id rule each answer one question in more than one place, so they are
shared. Keep code separate when the inputs or the shape do not match. For example, the two tray payloads and each
app's native stubs take different inputs, so merging them would force branches only one caller uses.
Share the mechanism and pass each app's settings as options. For example, `PollCadence` takes its
intervals and backoff cap as options, so both apps share the state machine but keep their own
timings. If a script runs inside a page and cannot import the module, build the script from the rule
instead of copying it by hand.

### Errors

Fail loudly on bad lookups or missing files: throw, or return an explicit failure that names what
was missing. Do not return `undefined` or an empty default that looks like success. If a fallback
makes sense, choose it where you have the context to explain it and log it.

### Testing

Test plain functions directly. Pull stateful logic out from behind module mocks into a plain
function. Swap dependencies at construction instead of mocking whole modules. Use simple fakes for
outside adapters.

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
