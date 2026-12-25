import { createPluginConfig } from '@kb-labs/devkit/tsup/plugin';

export default createPluginConfig({
  entry: [
    'src/index.ts',
    'src/manifest.v3.ts',
    'src/contracts/index.ts',
    'src/cli/index.ts',
    'src/cli/commands/**/*.ts',
  ],
  external: ['react', 'react-dom'],
});
