import { createPluginConfig } from '@kb-labs/devkit/tsup/plugin';

export default createPluginConfig({
  entry: [
    'src/**/*.ts',
    'src/index.ts',
    'src/manifest.ts',
    'src/commands/**/*.ts',
    'src/rest/handlers/**/*.ts',
  ],
});
