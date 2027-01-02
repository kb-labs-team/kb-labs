import { createPluginConfig } from '@kb-labs/devkit/tsup/plugin';

export default createPluginConfig({
  entry: [
    'src/index.ts',
    'src/manifest.ts',
    'src/contracts/**/*.ts',
    'src/core/**/*.ts',
    'src/cli/commands/**/*.ts',
    'src/rest/handlers/**/*.ts',
  ],
});
