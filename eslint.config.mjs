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
    // through account-surfaces.ts, so no other module may import a writer or call the tray
    // writer directly.
    files: ['apps/magimail/src/**/*.ts'],
    ignores: ['apps/magimail/src/account-surfaces.ts'],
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
      'no-restricted-syntax': [
        'error',
        {
          selector: 'CallExpression[callee.property.name="updateTrayData"]',
          message: 'Only account-surfaces.ts writes the tray, so the tray has one writer.',
        },
      ],
    },
  },
  {
    // Magical's dock badge has one writer for the same reason.
    files: ['apps/magical/src/**/*.ts'],
    ignores: ['apps/magical/src/account-surfaces.ts'],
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
    // Both apps write the dock badge inside dock.ts, which holds the counts the badge
    // blends, so no other module touches Electron's dock directly.
    files: ['apps/magimail/src/**/*.ts', 'apps/magical/src/**/*.ts'],
    ignores: ['apps/magimail/src/dock.ts', 'apps/magical/src/dock.ts'],
    rules: {
      'no-restricted-properties': [
        'error',
        {
          object: 'app',
          property: 'dock',
          message: 'Write the dock badge through dock.ts so its counts stay tracked.',
        },
      ],
    },
  },
);
