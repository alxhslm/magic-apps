import js from '@eslint/js';
import tseslint from 'typescript-eslint';

// Bare Node built-in names, which `node:*` alone does not cover. A lib module or a
// preload that imports any of these has left its process boundary.
const NODE_BUILTINS = [
  'assert',
  'buffer',
  'child_process',
  'cluster',
  'console',
  'constants',
  'crypto',
  'dgram',
  'diagnostics_channel',
  'dns',
  'domain',
  'events',
  'fs',
  'http',
  'http2',
  'https',
  'inspector',
  'module',
  'net',
  'os',
  'path',
  'perf_hooks',
  'process',
  'punycode',
  'querystring',
  'readline',
  'repl',
  'stream',
  'string_decoder',
  'sys',
  'timers',
  'tls',
  'trace_events',
  'tty',
  'url',
  'util',
  'v8',
  'vm',
  'wasi',
  'worker_threads',
  'zlib',
];
const NODE_BUILTIN_GROUPS = [
  ...NODE_BUILTINS,
  ...NODE_BUILTINS.map((name) => `${name}/*`),
  'node:*',
];
const NODE_BUILTIN_DYNAMIC = new RegExp(`^(${NODE_BUILTINS.join('|')})(\\/|$)`);

// Relative paths from lib or preload reach main at different depths, so match the path
// segment rather than only the `../main` spelling.
const MAIN_PATHS = ['**/main/**', '**/main.js', '**/main.ts'];
const PRELOAD_PATHS = ['**/preload/**', '**/preload.js'];

const DOCK_SELECTORS = [
  {
    name: 'dock-member',
    selector: 'MemberExpression[property.name="dock"]',
    message: 'Write the dock badge through dock.ts so its counts stay tracked.',
  },
  {
    name: 'dock-destructure',
    selector: 'VariableDeclarator > ObjectPattern > Property[key.name="dock"]',
    message: 'Write the dock badge through dock.ts so its counts stay tracked.',
  },
];
const NET_FETCH_SELECTORS = [
  {
    name: 'net-fetch',
    selector: 'MemberExpression[object.name="net"][property.name="fetch"]',
    message: "Fetch through the account's session (ses.fetch), never net.fetch.",
  },
  {
    name: 'electron-net-fetch',
    selector:
      'MemberExpression[object.object.name="electron"][object.property.name="net"][property.name="fetch"]',
    message: "Fetch through the account's session (ses.fetch), never net.fetch.",
  },
  {
    name: 'global-fetch',
    selector: 'MemberExpression[object.name="globalThis"][property.name="fetch"]',
    message: "Fetch through the account's session (ses.fetch), never the global fetch.",
  },
  {
    name: 'window-fetch',
    selector: 'MemberExpression[object.name="window"][property.name="fetch"]',
    message: "Fetch through the account's session (ses.fetch), never the global fetch.",
  },
  {
    name: 'self-fetch',
    selector: 'MemberExpression[object.name="self"][property.name="fetch"]',
    message: "Fetch through the account's session (ses.fetch), never the global fetch.",
  },
];
const BROWSER_WINDOW_SELECTORS = [
  {
    name: 'browser-window-member',
    selector: 'MemberExpression[property.name="BrowserWindow"]',
    message: 'The main window is a BaseWindow; BrowserWindow starts a hidden renderer.',
  },
  {
    name: 'browser-window-destructure',
    selector: 'VariableDeclarator > ObjectPattern > Property[key.name="BrowserWindow"]',
    message: 'The main window is a BaseWindow; BrowserWindow starts a hidden renderer.',
  },
];
const DYNAMIC_LIB_PRELOAD_SELECTORS = [
  {
    name: 'dynamic-node-prefix',
    selector: 'ImportExpression[source.value=/^node:/]',
    message: 'lib and preload modules may not import Node built-ins, so keep them free of IO.',
  },
  {
    name: 'dynamic-node-builtin',
    selector: `ImportExpression[source.value=/${NODE_BUILTIN_DYNAMIC.source}/]`,
    message: 'lib and preload modules may not import Node built-ins, so keep them free of IO.',
  },
  {
    name: 'dynamic-electron',
    selector: 'ImportExpression[source.value="electron"]',
    message:
      'lib modules may not import Electron, and a preload may use only contextBridge, ipcRenderer and webFrame.',
  },
  {
    name: 'dynamic-main-preload',
    selector: 'ImportExpression[source.value=/^(\\.\\.\\/)+(src\\/)?(main|preload)(\\/|\\.js$)/]',
    message: 'lib and preload modules may not import main or preload.',
  },
];
const PRELOAD_ELECTRON_SELECTORS = [
  {
    name: 'preload-electron-default',
    selector: 'ImportDeclaration[source.value="electron"] > ImportDefaultSpecifier',
    message: 'A preload may use only contextBridge, ipcRenderer and webFrame from electron.',
  },
  {
    name: 'preload-electron-namespace',
    selector: 'ImportDeclaration[source.value="electron"] > ImportNamespaceSpecifier',
    message: 'A preload may use only contextBridge, ipcRenderer and webFrame from electron.',
  },
  {
    name: 'preload-electron-named',
    selector:
      'ImportDeclaration[source.value="electron"] > ImportSpecifier:not([imported.name="contextBridge"]):not([imported.name="ipcRenderer"]):not([imported.name="webFrame"])',
    message: 'A preload may use only contextBridge, ipcRenderer and webFrame from electron.',
  },
];

const MAGIMAIL_SYNTAX_SELECTORS = [
  {
    name: 'update-tray-data',
    selector: 'CallExpression[callee.property.name="updateTrayData"]',
    message: 'Only account-surfaces.ts writes the tray, so the tray has one writer.',
  },
  {
    name: 'accounts-json',
    selector: 'Literal[value="accounts.json"]',
    message: 'Only account-store.ts names accounts.json, so the store owns the file.',
  },
  {
    name: 'settings-json',
    selector: 'Literal[value="settings.json"]',
    message: 'Only settings-store.ts names settings.json, so the store owns the file.',
  },
  {
    name: 'widget-cache-json',
    selector: 'Literal[value="widget-cache.json"]',
    message: 'Only widget-cache.ts names widget-cache.json, so the owner writes it.',
  },
  {
    name: 'unread-counts-json',
    selector: 'Literal[value="unread-counts.json"]',
    message: 'Only unread-count-store.ts names unread-counts.json, so the owner writes it.',
  },
  {
    name: 'default-client-preference',
    selector: 'Literal[value="default-client-preference.json"]',
    message: 'Only default-client.ts names default-client-preference.json, so the owner writes it.',
  },
  {
    name: 'theme-preference',
    selector: 'Literal[value="theme-preference.json"]',
    message: 'Only theme-manager.ts names theme-preference.json, so the owner writes it.',
  },
  {
    name: 'focus-filter-json',
    selector: 'Literal[value="focus-filter.json"]',
    message: 'Only focus-filter-manager.ts names focus-filter.json, so the owner writes it.',
  },
  {
    name: 'delivered-banners',
    selector: 'Literal[value="delivered-banners"]',
    message:
      'Only delivered-banners.ts names the delivered-banners directory, so the owner writes it.',
  },
  ...DOCK_SELECTORS,
  ...NET_FETCH_SELECTORS,
];
const MAGICAL_SYNTAX_SELECTORS = [
  {
    name: 'accounts-json',
    selector: 'Literal[value="accounts.json"]',
    message: 'Only accounts.ts names accounts.json, so the store owns the file.',
  },
  {
    name: 'settings-json',
    selector: 'Literal[value="settings.json"]',
    message: 'Only settings-store.ts names settings.json, so the store owns the file.',
  },
  {
    name: 'widget-cache-json',
    selector: 'Literal[value="widget-cache.json"]',
    message: 'Only widget-cache.ts names widget-cache.json, so the owner writes it.',
  },
  {
    name: 'focus-filter-json',
    selector: 'Literal[value="focus-filter.json"]',
    message: 'Only focus-filter-manager.ts names focus-filter.json, so the owner writes it.',
  },
  ...DOCK_SELECTORS,
  ...NET_FETCH_SELECTORS,
];

const MAGIMAIL_IMPORT_PATTERNS = [
  {
    name: 'AccountStore',
    group: ['**/account-store.js'],
    importNames: ['AccountStore'],
    allowTypeImports: true,
    message: 'Only main.ts constructs AccountStore, so accounts.json has one owner.',
  },
  {
    name: 'MailboxSources',
    group: ['**/mailbox-sources.js', '**/owners/mailbox/**', '**/index.js'],
    importNames: ['MailboxSources'],
    allowTypeImports: true,
    message: 'Only main.ts constructs MailboxSources, so account mail has one owner.',
  },
  {
    name: 'AtomFeedPoller',
    group: ['**/atom-poller.js', '**/owners/mailbox/**'],
    importNames: ['AtomFeedPoller'],
    allowTypeImports: true,
    message:
      'Only hybrid-feed-source.ts constructs AtomFeedPoller, so one source polls each account.',
  },
];
const MAGICAL_IMPORT_PATTERNS = [
  {
    name: 'AccountStore',
    group: ['**/account-store.js'],
    importNames: ['AccountStore'],
    allowTypeImports: true,
    message: 'Only main.ts constructs AccountStore, so accounts.json has one owner.',
  },
  {
    name: 'CalendarService',
    group: ['**/calendar-service.js', '**/owners/calendar/**'],
    importNames: ['CalendarService'],
    allowTypeImports: true,
    message: 'Only main.ts constructs CalendarService, so calendar state has one owner.',
  },
  {
    name: 'CalendarPoller',
    group: ['**/calendar-poller.js', '**/owners/calendar/**'],
    importNames: ['CalendarPoller'],
    allowTypeImports: true,
    message:
      'Only calendar-service.ts constructs CalendarPoller, so one service polls each account.',
  },
  {
    name: 'CalendarCache',
    group: ['**/calendar-cache.js', '**/owners/calendar/**'],
    importNames: ['CalendarCache'],
    allowTypeImports: true,
    message: 'Only calendar-service.ts constructs CalendarCache, so the service owns the cache.',
  },
];

const BROWSER_WINDOW_PATH = {
  name: 'electron',
  importNames: ['BrowserWindow'],
  message: 'The main window is a BaseWindow; BrowserWindow starts a hidden renderer.',
};

/** Strips the local `name` tag so a selector list can go straight into the rule options. */
function syntaxRule(selectors) {
  return ['error', ...selectors.map(({ selector, message }) => ({ selector, message }))];
}

/**
 * One rule configuration for the whole file set, plus later configs for files that are
 * exempt from some selectors or need extra ones. Flat config replaces a rule wholesale
 * when two config objects match a file, so an override repeats every selector the file
 * still needs rather than relying on a later config to merge them.
 */
function restrictedSyntaxConfigs(baseFiles, selectors, overrides = []) {
  return [
    { files: baseFiles, rules: { 'no-restricted-syntax': syntaxRule(selectors) } },
    ...overrides.map(({ files, omit = [], add = [] }) => ({
      files,
      rules: {
        'no-restricted-syntax': syntaxRule([
          ...selectors.filter((selector) => !omit.includes(selector.name)),
          ...add,
        ]),
      },
    })),
  ];
}

function withoutName(pattern) {
  const copy = { ...pattern };
  delete copy.name;
  return copy;
}

function importRule(patterns, paths) {
  return ['error', { ...(paths ? { paths } : {}), patterns: patterns.map(withoutName) }];
}

/** The `@typescript-eslint/no-restricted-imports` equivalent of `restrictedSyntaxConfigs`. */
function restrictedImportsConfigs(baseFiles, patterns, overrides = []) {
  return [
    {
      files: baseFiles,
      rules: { '@typescript-eslint/no-restricted-imports': importRule(patterns) },
    },
    ...overrides.map(({ files, omit = [], paths }) => ({
      files,
      rules: {
        '@typescript-eslint/no-restricted-imports': importRule(
          patterns.filter((pattern) => !omit.includes(pattern.name)),
          paths,
        ),
      },
    })),
  ];
}

/** The base `no-restricted-imports` equivalent, for rules that need no type-import option. */
function restrictedBaseImportsConfigs(baseFiles, patterns, overrides = []) {
  return [
    {
      files: baseFiles,
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: patterns.map(withoutName),
          },
        ],
      },
    },
    ...overrides.map(({ files, omit = [] }) => ({
      files,
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: patterns.filter((pattern) => !omit.includes(pattern.name)).map(withoutName),
          },
        ],
      },
    })),
  ];
}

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

  // Each attention surface has one writer. The tray and the widget cache are published
  // through account-surfaces.ts, so no other module may import a writer. main.ts may
  // repaint the dock badge when the badge mode changes, and Magical's main.ts passes the
  // widget-cache writer into MenuBarManager, which owns the write.
  ...restrictedBaseImportsConfigs(
    ['apps/magimail/src/**/*.ts'],
    [
      {
        name: 'updateDockBadge',
        group: ['**/dock.js'],
        importNames: ['updateDockBadge'],
        message: 'Only account-surfaces.ts writes the dock badge, so the badge has one writer.',
      },
      {
        name: 'refreshDockBadge',
        group: ['**/dock.js'],
        importNames: ['refreshDockBadge'],
        message:
          'Only account-surfaces.ts and main.ts repaint the dock badge, so its counts stay tracked.',
      },
      {
        name: 'refreshWidgetCacheSnapshot',
        group: ['**/widget-cache.js'],
        importNames: ['refreshWidgetCacheSnapshot'],
        message:
          'Only account-surfaces.ts writes the widget cache, so the widgets have one writer.',
      },
      {
        name: 'writeWidgetCache',
        group: ['**/widget-cache.js'],
        importNames: ['writeWidgetCache'],
        message:
          'Only widget-cache.ts writes the widget cache; account-surfaces.ts asks refreshWidgetCacheSnapshot.',
      },
    ],
    [
      {
        files: ['apps/magimail/src/main/surfaces/account-surfaces.ts'],
        omit: ['updateDockBadge', 'refreshWidgetCacheSnapshot'],
      },
      {
        files: ['apps/magimail/src/main.ts'],
        omit: ['refreshDockBadge'],
      },
    ],
  ),
  ...restrictedBaseImportsConfigs(
    ['apps/magical/src/**/*.ts'],
    [
      {
        name: 'updateDockBadge',
        group: ['**/dock.js'],
        importNames: ['updateDockBadge'],
        message: 'Only account-surfaces.ts writes the dock badge, so the badge has one writer.',
      },
      {
        name: 'writeWidgetCache',
        group: ['**/widget-cache.js'],
        importNames: ['writeWidgetCache'],
        message:
          'Only main.ts passes writeWidgetCache into MenuBarManager, so the menu bar owns the widget cache write.',
      },
    ],
    [
      {
        files: ['apps/magical/src/main/surfaces/account-surfaces.ts'],
        omit: ['updateDockBadge'],
      },
      {
        files: ['apps/magical/src/main.ts'],
        omit: ['writeWidgetCache'],
      },
    ],
  ),

  // Writes to the tray and to the persisted account, settings, widget, unread-count,
  // preference, focus-filter and delivered-banner files go through their owner modules.
  // Each owner is exempt only from the selector for the file or surface it owns.
  ...restrictedSyntaxConfigs(['apps/magimail/src/**/*.ts'], MAGIMAIL_SYNTAX_SELECTORS, [
    {
      files: ['apps/magimail/src/main/surfaces/account-surfaces.ts'],
      omit: ['update-tray-data'],
    },
    {
      files: ['apps/magimail/src/main/owners/accounts/account-store.ts'],
      omit: ['accounts-json'],
    },
    {
      files: ['apps/magimail/src/main/owners/settings/settings-store.ts'],
      omit: ['settings-json'],
    },
    {
      files: ['apps/magimail/src/main/owners/widgets/widget-cache.ts'],
      omit: ['widget-cache-json'],
    },
    {
      files: ['apps/magimail/src/main/owners/mailbox/unread-count-store.ts'],
      omit: ['unread-counts-json'],
    },
    {
      files: ['apps/magimail/src/main/owners/default-client/default-client.ts'],
      omit: ['default-client-preference'],
    },
    {
      files: ['apps/magimail/src/main/owners/theme/theme-manager.ts'],
      omit: ['theme-preference'],
    },
    {
      files: ['apps/magimail/src/main/owners/focus-filter/focus-filter-manager.ts'],
      omit: ['focus-filter-json'],
    },
    {
      files: ['apps/magimail/src/main/owners/delivered-banners/delivered-banners.ts'],
      omit: ['delivered-banners'],
    },
    {
      files: ['apps/magimail/src/main/owners/dock/dock.ts'],
      omit: ['dock-member', 'dock-destructure'],
    },
    {
      files: ['apps/magimail/src/main.ts'],
      add: BROWSER_WINDOW_SELECTORS,
    },
    {
      files: ['apps/magimail/src/lib/**/*.ts', 'apps/magimail/src/preload/**/*.ts'],
      add: DYNAMIC_LIB_PRELOAD_SELECTORS,
    },
    {
      files: ['apps/magimail/src/preload/**/*.ts'],
      add: [...DYNAMIC_LIB_PRELOAD_SELECTORS, ...PRELOAD_ELECTRON_SELECTORS],
    },
  ]),
  ...restrictedSyntaxConfigs(['apps/magical/src/**/*.ts'], MAGICAL_SYNTAX_SELECTORS, [
    {
      files: ['apps/magical/src/main/owners/accounts/accounts.ts'],
      omit: ['accounts-json'],
    },
    {
      files: ['apps/magical/src/main/owners/settings/settings-store.ts'],
      omit: ['settings-json'],
    },
    {
      files: ['apps/magical/src/main/owners/widgets/widget-cache.ts'],
      omit: ['widget-cache-json'],
    },
    {
      files: ['apps/magical/src/main/owners/focus-filter/focus-filter-manager.ts'],
      omit: ['focus-filter-json'],
    },
    {
      files: ['apps/magical/src/main/owners/dock/dock.ts'],
      omit: ['dock-member', 'dock-destructure'],
    },
    {
      files: ['apps/magical/src/main.ts'],
      add: BROWSER_WINDOW_SELECTORS,
    },
    {
      files: ['apps/magical/src/lib/**/*.ts', 'apps/magical/src/preload/**/*.ts'],
      add: DYNAMIC_LIB_PRELOAD_SELECTORS,
    },
    {
      files: ['apps/magical/src/preload/**/*.ts'],
      add: [...DYNAMIC_LIB_PRELOAD_SELECTORS, ...PRELOAD_ELECTRON_SELECTORS],
    },
  ]),

  // The dock badge lives in dock.ts, which holds the counts the badge blends, and every
  // request goes through the account's session rather than Electron's net or global fetch.
  // The dock selectors and fetch selectors live with the other syntax rules above; the
  // global fetch name is denied here so a bare `fetch` call is caught too.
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
    // lib holds pure modules: no Electron, no Node built-ins, no timers, no imports from
    // main or preload. Type-only imports from main are still allowed on this branch because
    // the shared types have not moved to lib yet; Electron type imports are never allowed.
    files: ['apps/magimail/src/lib/**/*.ts', 'apps/magical/src/lib/**/*.ts'],
    rules: {
      'no-restricted-globals': [
        'error',
        {
          name: 'fetch',
          message: "Fetch through the account's session (ses.fetch), never the global fetch.",
        },
        {
          name: 'setTimeout',
          message: 'lib modules run without timers, so keep lib pure.',
        },
        {
          name: 'setInterval',
          message: 'lib modules run without timers, so keep lib pure.',
        },
        {
          name: 'setImmediate',
          message: 'lib modules run without timers, so keep lib pure.',
        },
        {
          name: 'clearTimeout',
          message: 'lib modules run without timers, so keep lib pure.',
        },
        {
          name: 'clearInterval',
          message: 'lib modules run without timers, so keep lib pure.',
        },
        {
          name: 'clearImmediate',
          message: 'lib modules run without timers, so keep lib pure.',
        },
      ],
    },
  },

  // Only main.ts constructs the account, mailbox and poller owners, so each owns its
  // resource from one instance. Type-only imports stay free everywhere.
  ...restrictedImportsConfigs(['apps/magimail/src/main/**/*.ts'], MAGIMAIL_IMPORT_PATTERNS, [
    {
      files: ['apps/magimail/src/main/owners/mailbox/hybrid-feed-source.ts'],
      omit: ['AtomFeedPoller'],
    },
    {
      files: ['apps/magimail/src/main/owners/mailbox/index.ts'],
      omit: ['MailboxSources'],
    },
  ]),
  ...restrictedImportsConfigs(['apps/magimail/src/main.ts'], MAGIMAIL_IMPORT_PATTERNS, [
    {
      files: ['apps/magimail/src/main.ts'],
      omit: ['AccountStore', 'MailboxSources'],
      paths: [BROWSER_WINDOW_PATH],
    },
  ]),
  ...restrictedImportsConfigs(['apps/magical/src/main/**/*.ts'], MAGICAL_IMPORT_PATTERNS, [
    {
      files: ['apps/magical/src/main/owners/calendar/calendar-service.ts'],
      omit: ['CalendarPoller', 'CalendarCache'],
    },
  ]),
  ...restrictedImportsConfigs(['apps/magical/src/main.ts'], MAGICAL_IMPORT_PATTERNS, [
    {
      files: ['apps/magical/src/main.ts'],
      omit: ['AccountStore', 'CalendarService'],
      paths: [BROWSER_WINDOW_PATH],
    },
  ]),

  ...restrictedImportsConfigs(
    ['apps/magimail/src/lib/**/*.ts', 'apps/magical/src/lib/**/*.ts'],
    [
      {
        name: 'lib-electron',
        group: ['electron'],
        message: 'lib modules run without Electron, so keep lib pure.',
      },
      {
        name: 'lib-node-builtins',
        group: NODE_BUILTIN_GROUPS,
        message: 'lib modules run without Node built-ins or IO, so keep lib pure.',
      },
      {
        name: 'lib-preload',
        group: PRELOAD_PATHS,
        message: 'lib modules may import only lib, @magic-apps/core and data files.',
      },
      {
        name: 'lib-main',
        group: MAIN_PATHS,
        allowTypeImports: true,
        message:
          'lib modules may import only lib, @magic-apps/core and data files; type-only imports from main are allowed on this branch while shared types still live in main.',
      },
    ],
  ),

  // A preload runs in the renderer process. It may use renderer-safe Electron APIs,
  // lib modules and core, never main-process APIs or modules.
  ...restrictedImportsConfigs(
    ['apps/magimail/src/preload/**/*.ts', 'apps/magical/src/preload/**/*.ts'],
    [
      {
        name: 'preload-node-builtins',
        group: NODE_BUILTIN_GROUPS,
        message: 'A preload runs in the renderer process, so it may not import Node built-ins.',
      },
      {
        name: 'preload-main',
        group: MAIN_PATHS,
        allowTypeImports: true,
        message:
          'A preload may import only lib modules and core; type-only imports from main are allowed on this branch while shared types still live in main.',
      },
    ],
  ),
);
