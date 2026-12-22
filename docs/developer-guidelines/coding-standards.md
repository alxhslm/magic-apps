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

Give each piece of code one job. Callers should ask for what they want, not how it works. Hide the
detail behind the interface: DOM selectors and click sequences, file paths and formats, native
calls, network requests, and the state a class keeps between calls. A wrapper hides the DOM or
native call, a cache hides the ledger and file format, a store hides the file, and a service hides
which account or adapter it used. If a caller or a test has to know a private field, a module-level
singleton or the shape of a file, the detail has leaked out.

### One job

Give each piece of code one job: one piece of state, one outside system to wrap, or one rule. The
calendar cache, day ledger and task settle belong together because they answer one question about
which days are covered. Splitting by line count or method count gives you more files without
smaller ideas. A file being long is not a reason to split it.

### Functions, classes and wrappers

Use one of three shapes:

- **A plain function** when the rule is the same every time and nothing has to be remembered
  between calls, such as decoding calendar data, expanding recurring events, building a tray
  payload or deciding whether a failed link deserves a dialog. You test it directly, with no
  mocks.
- **A class** when state has to last across calls, such as the calendar cache, poll cadence,
  renderer pool or a store. The class owns that state, its methods keep it consistent, and its
  constructor takes what it needs from outside.
- **A wrapper behind an interface** when the code talks to the DOM, the native addon, the
  filesystem or the network. Callers depend on the interface and tests pass a fake; the wrapper
  holds the real calls.

Do not make a class just to hold functions. Do not spread a state machine across plain functions
with module-level variables either. If the logic is stuck inside a stateful class and tests reach
it through module mocks, it is probably a plain function waiting to come out. Put required
collaborators before optional ones in the constructor, so forgetting one fails to compile.

### Composition

Prefer composition over inheritance. Hold the pieces you need instead of subclassing to reuse
them: `CalendarService` holds `CalendarCache` and `PollCadence`, and `AccountsManager` holds
`RendererPool`. Pass outside tools in when you create the object, including settings, accounts, the
Electron session, clocks, timers and link openers. A test can then replace the piece it cares about
instead of mocking the whole module. Do not add an interface with one implementation unless a
test or an outside system needs it; a wrapper that only forwards calls hides nothing.

### When to split

Split when you can name two jobs inside the same piece of code. A file or function being long is not
a reason. Where to split depends on what you are splitting.

- **Split a function** when part of it makes a decision and another part reads a file, touches the
  DOM or changes state. Pull the decision into a plain function that takes what it needs and
  returns the answer, and leave the caller to do the IO and state change. `buildTrayPayload` is one
  job: turning state into a payload. The menu bar manager keeps the deduplication and sending. If
  you cannot name what the pulled-out function returns, it is not a separate rule yet.
- **Split a class** when a group of fields and the methods that use them answer one question
  without the rest of the class. Move that group of fields, the methods that touch them, and the
  file reads and writes for them into a new class in its own file, then pass that class into the
  old one. `CalendarService` moved its cached events, loaded days, range coverage, pruning and
  `event-cache.json` into `CalendarCache`. Split along that group of fields, not along a list of
  method names. A new class with no state should be a plain function or a wrapper instead.
- **Split for a second caller** when another caller needs the same state flow. Move the shared
  state into one class that both callers hold. `CalendarService` and the mail poller each carried
  their own timer, backoff, suspend flag and hint debounce; those became `PollCadence`. If the
  callers share only a rule and no state, share a plain function instead.
- **Split because a test cannot reach it** when a test needs a private field or a module mock to
  exercise one rule. Do not make the field public or cast the object to reach inside. Move the
  state or rule into its own object with public methods and let the test use those. A cast or a
  module mock in a test is a sign the split is in the wrong place.
- **Split because one rule fails on its own** when one part has its own ways to go wrong and you can
  test it without the code around it. Day coverage is the example: a stale event lingers, a page
  refetches a month, or a tick un-ticks. Those failures are unrelated to polling or alerts, so the
  cache and day ledger moved out of `CalendarService`.

Leave the code together when the parts change for the same reason and fail together. The cache, day
ledger and task settle stayed in `CalendarCache` because they answer the same question about which
days are covered. Everything else is tidying.

### Share or duplicate

Share code when two copies could drift on the same rule, or when more than two callers need it.
Poll cadence, the busy-page probe, the deep-link failure policy and the thread-id rule are shared
because a fix to one copy has to change the others. Keep code separate when the inputs or the
shape do not match, as with the two tray payloads or each app's native stubs; merging those would
force branches only one caller uses. Share the mechanism and pass each app's settings as options,
the way `PollCadence` takes its intervals and backoff cap. If a script runs inside a page and
cannot import the module, build the script from the rule instead of copying it by hand.

### Errors

Fail loudly on bad lookups or missing files. Do not invent a quiet default that hides a bug until
later. If a fallback makes sense, choose it where you have the context to explain it and log it.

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
