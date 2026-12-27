import reactPreset from '@kb-labs/devkit/eslint/react.js';
import { pluginBoundaryConfig } from '@kb-labs/devkit/eslint/plugin.js';

export default [
  ...reactPreset,
  pluginBoundaryConfig,
  {
    files: ['src/studio/**/*.tsx'],
    languageOptions: {
      globals: {
        atob: 'readonly',
      },
    },
  },
];
