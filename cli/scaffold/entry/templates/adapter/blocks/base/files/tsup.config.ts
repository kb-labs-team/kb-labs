import { createNodeConfig } from '@kb-labs/devkit/tsup/node';

export default createNodeConfig({
  entry: ['src/index.ts', 'src/manifest.ts'],
  dts: { resolve: true },
});
