import { defineConfig } from 'tsup';

// Stamped into the main bundle at compile time so the main process can refuse
// to start a packaged pre-release build once it is more than 90 days old; see
// `prerelease-build-expiry.ts` in @magic-apps/core. MAGIC_BUILD_TIMESTAMP pins the
// stamp, so a packaged build can be made to look old and the refusal verified.
const BUILD_TIMESTAMP = Number(process.env.MAGIC_BUILD_TIMESTAMP) || Date.now();

export default defineConfig({
  define: { __BUILD_TIMESTAMP__: JSON.stringify(BUILD_TIMESTAMP) },
  // `calendar-decoder`, `calendar-recurrence`, `calendar-poller`, `tasks-poller`, `event-links` and
  // `calendar-css` are entries of their own so the canaries in `tools/` can require the production
  // modules without pulling in electron.
  entry: [
    'src/main.ts',
    'src/preload/calendar-preload.ts',
    'src/lib/calendar-css.ts',
    'src/main/calendar-decoder.ts',
    'src/main/calendar-recurrence.ts',
    'src/main/owners/calendar/calendar-poller.ts',
    'src/main/owners/tasks/tasks-poller.ts',
    'src/main/event-links.ts',
  ],
  format: ['cjs'],
  clean: true,
  external: ['electron'],
  sourcemap: true,
  target: 'node20',
});
