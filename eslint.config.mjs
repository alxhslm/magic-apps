import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/release/**',
      '**/out/**',
      '**/_site/**',
      '**/.astro/**',
      '**/*.d.ts',
      '**/coverage/**',
      '**/resources/extensions/**',
      '**/resources/**',
      // Agent worktrees are whole clones of the repo. Linting them reports
      // every finding twice and pins them to paths that are not the checkout.
      '.claude/worktrees/**',
    ],
  },
  {
    // Repo tooling runs under Node, not in a renderer, so it gets Node globals.
    files: ['**/scripts/**/*.{js,mjs,cjs}', 'tools/**/*.{js,mjs,cjs}'],
    languageOptions: {
      globals: {
        console: 'readonly',
        process: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        setInterval: 'readonly',
        clearInterval: 'readonly',
      },
    },
  },
  {
    rules: {
      // Errors, not warnings: ESLint exits 0 on warnings, so a warning never fails
      // the required lint check.
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
  {
    // Each attention surface has one writer. The tray and the widget cache are published
    // through account-surfaces.ts, so no other module may import a writer.
    files: ['apps/magimail/src/**/*.ts'],
    ignores: ['apps/magimail/src/main/surfaces/account-surfaces.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/dock.js'],
              importNames: ['updateDockBadge'],
              message:
                'Only account-surfaces.ts writes the dock badge, so the badge has one writer.',
            },
            {
              group: ['**/widget-cache.js'],
              importNames: ['refreshWidgetCacheSnapshot'],
              message:
                'Only account-surfaces.ts writes the widget cache, so the widgets have one writer.',
            },
          ],
        },
      ],
    },
  },
  {
    // Magical's dock badge has one writer for the same reason.
    files: ['apps/magical/src/**/*.ts'],
    ignores: ['apps/magical/src/main/surfaces/account-surfaces.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/dock.js'],
              importNames: ['updateDockBadge'],
              message:
                'Only account-surfaces.ts writes the dock badge, so the badge has one writer.',
            },
          ],
        },
      ],
    },
  },
  {
    // Writes to the tray and to the persisted account, settings, widget and unread-count
    // files go through their owner modules.
    files: ['apps/magimail/src/**/*.ts'],
    ignores: [
      'apps/magimail/src/main/surfaces/account-surfaces.ts',
      'apps/magimail/src/main/owners/accounts/account-store.ts',
      'apps/magimail/src/main/owners/settings/settings-store.ts',
      'apps/magimail/src/main/owners/widgets/widget-cache.ts',
      'apps/magimail/src/main/owners/mailbox/unread-count-store.ts',
    ],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'CallExpression[callee.property.name="updateTrayData"]',
          message: 'Only account-surfaces.ts writes the tray, so the tray has one writer.',
        },
        {
          selector: 'Literal[value="accounts.json"]',
          message: 'Only account-store.ts names accounts.json, so the store owns the file.',
        },
        {
          selector: 'Literal[value="settings.json"]',
          message: 'Only settings-store.ts names settings.json, so the store owns the file.',
        },
        {
          selector: 'Literal[value="widget-cache.json"]',
          message: 'Only widget-cache.ts names widget-cache.json, so the owner writes it.',
        },
        {
          selector: 'Literal[value="unread-counts.json"]',
          message: 'Only unread-count-store.ts names unread-counts.json, so the owner writes it.',
        },
      ],
    },
  },
  {
    files: ['apps/magical/src/**/*.ts'],
    ignores: [
      'apps/magical/src/main/owners/accounts/accounts.ts',
      'apps/magical/src/main/owners/settings/settings-store.ts',
      'apps/magical/src/main/owners/widgets/widget-cache.ts',
    ],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'Literal[value="accounts.json"]',
          message: 'Only accounts.ts names accounts.json, so the store owns the file.',
        },
        {
          selector: 'Literal[value="settings.json"]',
          message: 'Only settings-store.ts names settings.json, so the store owns the file.',
        },
        {
          selector: 'Literal[value="widget-cache.json"]',
          message: 'Only widget-cache.ts names widget-cache.json, so the owner writes it.',
        },
      ],
    },
  },
  {
    // The dock badge lives in dock.ts, which holds the counts the badge blends, and every
    // request goes through the account's session rather than Electron's net or global fetch.
    files: ['apps/magimail/src/**/*.ts', 'apps/magical/src/**/*.ts'],
    ignores: [
      'apps/magimail/src/main/owners/dock/dock.ts',
      'apps/magical/src/main/owners/dock/dock.ts',
    ],
    rules: {
      'no-restricted-properties': [
        'error',
        {
          object: 'app',
          property: 'dock',
          message: 'Write the dock badge through dock.ts so its counts stay tracked.',
        },
        {
          object: 'net',
          property: 'fetch',
          message: "Fetch through the account's session (ses.fetch), never net.fetch.",
        },
      ],
    },
  },
  {
    files: ['apps/magimail/src/**/*.ts', 'apps/magical/src/**/*.ts'],
    rules: {
      'no-restricted-globals': [
        'error',
        {
          name: 'fetch',
          message: "Fetch through the account's session (ses.fetch), never the global fetch.",
        },
      ],
    },
  },
  {
    // The main window is a BaseWindow; a BrowserWindow starts a hidden renderer.
    files: ['apps/magimail/src/main.ts', 'apps/magical/src/main.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'electron',
              importNames: ['BrowserWindow'],
              message: 'The main window is a BaseWindow; BrowserWindow starts a hidden renderer.',
            },
          ],
        },
      ],
    },
  },
  {
    // Only main.ts constructs the account, mailbox and poller owners, so each owns its
    // resource from one instance. Type imports stay free everywhere.
    files: ['apps/magimail/src/**/*.ts'],
    ignores: [
      'apps/magimail/src/main.ts',
      'apps/magimail/src/main/owners/mailbox/hybrid-feed-source.ts',
    ],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/account-store.js'],
              importNames: ['AccountStore'],
              allowTypeImports: true,
              message: 'Only main.ts constructs AccountStore, so accounts.json has one owner.',
            },
            {
              group: ['**/owners/mailbox/**'],
              importNames: ['MailboxSources'],
              allowTypeImports: true,
              message: 'Only main.ts constructs MailboxSources, so account mail has one owner.',
            },
            {
              group: ['**/owners/mailbox/**'],
              importNames: ['AtomFeedPoller'],
              allowTypeImports: true,
              message:
                'Only hybrid-feed-source.ts constructs AtomFeedPoller, so one source polls each account.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['apps/magical/src/**/*.ts'],
    ignores: [
      'apps/magical/src/main.ts',
      'apps/magical/src/main/owners/calendar/calendar-service.ts',
    ],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/account-store.js'],
              importNames: ['AccountStore'],
              allowTypeImports: true,
              message: 'Only main.ts constructs AccountStore, so accounts.json has one owner.',
            },
            {
              group: ['**/owners/calendar/**'],
              importNames: ['CalendarService'],
              allowTypeImports: true,
              message: 'Only main.ts constructs CalendarService, so calendar state has one owner.',
            },
            {
              group: ['**/owners/calendar/**'],
              importNames: ['CalendarPoller'],
              allowTypeImports: true,
              message:
                'Only calendar-service.ts constructs CalendarPoller, so one service polls each account.',
            },
            {
              group: ['**/owners/calendar/**'],
              importNames: ['CalendarCache'],
              allowTypeImports: true,
              message:
                'Only calendar-service.ts constructs CalendarCache, so the service owns the cache.',
            },
          ],
        },
      ],
    },
  },
  {
    // lib holds pure modules: no Electron, no IO, no imports from main or preload. Type
    // imports are fine because they erase at build time.
    files: ['apps/magimail/src/lib/**/*.ts', 'apps/magical/src/lib/**/*.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['electron', 'node:*'],
              message: 'lib modules run without Electron or IO, so keep lib pure.',
            },
            {
              group: ['../main/**', '../preload/**', '../*.js', '../../*.js'],
              allowTypeImports: true,
              message:
                'lib modules may import only lib, @magic-apps/core and data files; type imports are fine.',
            },
          ],
        },
      ],
    },
  },
  {
    // A preload runs in the renderer process. It may use renderer-safe Electron APIs,
    // lib modules and core, never main-process APIs or modules.
    files: ['apps/magimail/src/preload/**/*.ts', 'apps/magical/src/preload/**/*.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['../main/**'],
              allowTypeImports: true,
              message:
                'A preload may import only lib modules and core; type imports from main are fine.',
            },
            {
              group: ['electron'],
              importNames: [
                'app',
                'autoUpdater',
                'BrowserWindow',
                'BaseWindow',
                'clipboard',
                'crashReporter',
                'dialog',
                'globalShortcut',
                'ipcMain',
                'Menu',
                'MenuItem',
                'nativeImage',
                'nativeTheme',
                'net',
                'Notification',
                'powerMonitor',
                'protocol',
                'safeStorage',
                'screen',
                'session',
                'shell',
                'systemPreferences',
                'TouchBar',
                'Tray',
                'webContents',
              ],
              message:
                'A preload may use only contextBridge, ipcRenderer and webFrame from electron.',
            },
          ],
        },
      ],
    },
  },
);
