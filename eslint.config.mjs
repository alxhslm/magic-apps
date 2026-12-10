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
      // Errors, not warnings: ESLint exits 0 on warnings, so as warnings these two
      // could accumulate to 185 with CI green. `pnpm lint` is a required check, and
      // these rules are now only worth having if they fail it.
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
);
