/**
 * ESLint configuration for @kb-labs/workflow-studio
 */
import reactPreset from '@kb-labs/devkit/eslint/react.js';

export default [
  ...reactPreset,
  // Dotted i18n translation keys (src/i18n/messages.ts) and colon-delimited
  // node IDs / i18n fixtures in tests trigger @typescript-eslint/naming-convention.
  {
    files: ['src/i18n/messages.ts', 'src/__tests__/**/*.ts', 'src/__tests__/**/*.tsx'],
    rules: {
      '@typescript-eslint/naming-convention': 'off',
    },
  },
];
