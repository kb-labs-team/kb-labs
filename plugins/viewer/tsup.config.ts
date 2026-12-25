import { createPluginConfig } from '@kb-labs/devkit/tsup/plugin';

export default createPluginConfig({
  entry: [
    'src/**/*.ts',
    '!src/**/*.d.ts',
    'src/index.ts',
    'src/manifest.ts',
    'src/rest/schemas.ts',
    'src/rest/handlers/*.ts',
  ],
  external: ['@kb-labs/viewer/contracts', '@kb-labs/viewer/core'],
});
