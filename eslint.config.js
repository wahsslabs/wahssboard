// The base is recommended from @eslint/js. Rules are added to it, never taken away.
import js from '@eslint/js';
import globals from 'globals';
import react from 'eslint-plugin-react';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';

export default [
  // Files that are built, or written by a running server.
  { ignores: ['dist/', 'build/', 'logs/'] },
  js.configs.recommended,
  {
    rules: {
      // `_` first in the name: a parameter that is not used on purpose, kept for the callers.
      'no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      // `try { localStorage… } catch {}` may be silent.
      'no-empty': ['error', { allowEmptyCatch: true }],
    },
  },
  {
    // Every ending is listed: in a file with another one the rules of hooks would not apply,
    // and nothing would say so.
    files: ['src/**/*.{js,jsx,ts,tsx}'],
    plugins: { react, 'react-hooks': reactHooks },
    languageOptions: {
      globals: globals.browser,
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    rules: {
      // Without it, a component that is only used in JSX counts as unused.
      'react/jsx-uses-vars': 'error',
      'react-hooks/rules-of-hooks': 'error',
      // Off on purpose: some lists of dependencies are shorter than the rule wants. The lock in
      // CardDetailPanel, for example, must only be taken again for a new card.
      'react-hooks/exhaustive-deps': 'off',
    },
  },
  {
    // tsc and Vite both accept an import of a .js file that is really .ts. Here it is an error.
    files: ['src/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': ['error', { patterns: [{ regex: '^\\.{1,2}/.*\\.jsx?$', message: 'import with the real ending of the file (.ts/.tsx)' }] }],
      // A callback typed (...args: any[]) takes its arguments in any order, and tsc does not
      // notice.
      'no-restricted-syntax': ['error', { selector: 'TSFunctionType > RestElement > TSTypeAnnotation > TSArrayType > TSAnyKeyword', message: 'a callback typed (...args: any[]): write the real parameters' }],
    },
  },
  {
    // The rules of ESLint itself do not know types: they report a type as unused, a name from a
    // type as undefined, and an overload as declared twice. typescript-eslint has the first
    // rule, and tsc catches the other two.
    files: ['**/*.{ts,tsx}'],
    languageOptions: { parser: tseslint.parser },
    plugins: { '@typescript-eslint': tseslint.plugin },
    rules: {
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      'no-undef': 'off',
      'no-redeclare': 'off',
    },
  },
  {
    files: ['server/**/*.{js,ts}', 'tools/**/*.{js,ts}', 'site/*.ts', 'bin/wahss', 'bin/**/*.ts', '**/*.{mjs,cjs}', '.claude/hooks/*.{js,ts}', '*.config.js'],
    languageOptions: { globals: globals.node },
  },
  {
    files: ['site/film.js'],
    languageOptions: { globals: globals.browser },
  },
  {
    // \x01–\x03 are marks that the sanitizer puts in the text, on purpose in every regex.
    files: ['server/html-sanitize.*'],
    rules: { 'no-control-regex': 'off' },
  },
];
