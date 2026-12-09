import { defineConfig } from 'tsup';

export default defineConfig({
  entry: [
    'src/index.ts',
    'src/notifications.ts',
    'src/notification-authorization.ts',
    'src/logger.ts',
    'src/diagnostics.ts',
    'src/ui-strings.ts',
    'src/debug-flags.ts',
  ],
  format: ['cjs', 'esm'],
  dts: true,
  clean: true,
  external: ['electron', 'electron-log'],
  sourcemap: true,
  target: 'node20',
});
