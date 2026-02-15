import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';
import eslintConfigPrettier from 'eslint-config-prettier';

/**
 * ESLint Configuration
 *
 * ## File Size Limit (max-lines rule)
 *
 * Non-test TypeScript files are limited to 400 lines (excluding blank lines and comments).
 * This promotes:
 * - Modular design with single-responsibility files
 * - Better code navigability and maintainability
 * - Easier code review and testing
 *
 * The rule is enforced in CI via `npm run lint`.
 *
 * ### Exclusions
 * - Test files (*.test.ts) - Test files often need extensive setup
 * - Test utilities (src/test/*) - Fixtures and compliance tests are test infrastructure
 *
 * ### Adding New Exclusions
 * If a file legitimately needs to exceed 400 lines, add it to the temporary exclusions
 * section below with a TODO comment explaining the plan for future refactoring.
 */
export default tseslint.config(
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  eslintConfigPrettier,
  {
    files: ['src/**/*.ts'],
    languageOptions: {
      parserOptions: {
        project: './tsconfig.json',
      },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/no-explicit-any': 'warn',
      'prefer-const': 'error',
      'no-console': 'off',
      // Enforce 400-line limit for production files (M2 remediation)
      // Prevents file bloat and encourages modular design
      'max-lines': [
        'error',
        {
          max: 400,
          skipBlankLines: true,
          skipComments: true,
        },
      ],
    },
  },
  // Disable max-lines for test files (*.test.ts)
  {
    files: ['src/**/*.test.ts'],
    rules: {
      'max-lines': 'off',
    },
  },
  // Disable max-lines for test utilities directory
  {
    files: ['src/test/**/*.ts'],
    rules: {
      'max-lines': 'off',
    },
  },
  // Temporary exclusions for files requiring future refactoring
  // TODO: Refactor these files to be under 400 lines
  {
    files: [
      'src/services/WorktreeCleanupService.ts',
      'src/SessionManager.ts',
    ],
    rules: {
      'max-lines': 'off',
    },
  },
  {
    ignores: ['dist/**', 'node_modules/**', '*.test.ts'],
  }
);
