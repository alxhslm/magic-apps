---
paths:
  - 'apps/magimail/src/main.ts'
  - 'apps/magimail/src/main/windows/window.ts'
  - 'apps/magimail/src/main/windows/accounts-manager.ts'
  - 'apps/magical/src/main.ts'
  - 'apps/magical/src/main/windows/accounts-manager.ts'
---

- **The main window is a `BaseWindow`, never a `BrowserWindow`.** A `BrowserWindow` starts a hidden
  renderer even when a `WebContentsView` covers it. See
  [`performance-optimisation.md`](../../docs/shared/performance-optimisation.md#eliminate-the-phantom-renderer).
- **Fetch background data through the account's session, never `net.fetch` or the global `fetch`.**
  See the `sessions-security` rule for why.
- **Native surfaces are callbacks, not a pipe.** The status item, the popover and the Settings window
  are SwiftUI in the dylib the addon links, so their events arrive through the addon. See
  [`process-model-and-ipc.md`](../../docs/shared/process-model-and-ipc.md).
- **Gate every development handle.** Anything put on `globalThis` for debugging sits behind
  `process.env.DEBUG` or a non-production check.
