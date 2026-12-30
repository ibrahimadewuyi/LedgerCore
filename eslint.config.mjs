import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['**/node_modules/', '**/dist/', '**/coverage/', '**/generated/', '.claude/'] },
  js.configs.recommended,
  {
    files: ['**/*.ts', '**/*.mts'],
    extends: [tseslint.configs.recommendedTypeChecked],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
  },
  {
    // Every transaction goes through TransactionRunner, which knows that it is open (ADR-018).
    files: ['apps/**/*.ts'],
    ignores: ['apps/api/src/database/transaction-runner.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          // Any use of the name: a call, a destructured property or a computed one.
          selector: ':matches(Identifier[name="$transaction"], Literal[value="$transaction"], TemplateElement[value.raw="$transaction"])',
          message: 'Use TransactionRunner.run instead of $transaction.',
        },
      ],
    },
  },
);
