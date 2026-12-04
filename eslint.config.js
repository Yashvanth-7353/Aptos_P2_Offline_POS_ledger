import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import tseslint from 'typescript-eslint';

/**
 * Flat ESLint configuration.
 *
 * Type-aware rules are enabled for TypeScript so mistakes such as floating
 * promises or unchecked values are caught statically. Prettier owns formatting;
 * `eslint-config-prettier` last disables rules that would fight it.
 */
export default tseslint.config(
  {
    ignores: ['dist/**', 'node_modules/**', 'coverage/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    files: ['**/*.ts'],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // `verbatimModuleSyntax` is enabled, so type-only imports must say so.
      '@typescript-eslint/consistent-type-imports': 'error',
      // CONVENTIONS.md forbids `any`: untrusted values are `unknown` + validation.
      '@typescript-eslint/no-explicit-any': 'error',
    },
  },
  {
    files: ['**/*.js'],
    ...tseslint.configs.disableTypeChecked,
  },
  prettier,
);
