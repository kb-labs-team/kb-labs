import { createPluginConfig } from '@kb-labs/devkit/tsup/plugin';

export default createPluginConfig({
  entry: ['src/index.ts', 'src/manifest.ts'],
  dts: {
    resolve: false,
  },
});
