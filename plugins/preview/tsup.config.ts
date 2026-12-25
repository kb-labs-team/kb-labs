import { defineConfig } from 'tsup';
import nodePreset from '@kb-labs/devkit/tsup/node';

export default defineConfig({
  ...nodePreset,
  tsconfig: 'tsconfig.build.json',
  entry: [
    'src/index.ts',
    'src/manifest.ts',
    'src/contracts/index.ts',
    'src/core/index.ts',
    'src/commands/**/*.ts',
    'src/workflows/**/*.ts',
    'src/rest/**/*.ts',
    'src/studio/preview-page.ts',
  ],
  external: [
    '@kb-labs/sdk',
  ],
  clean: true,
  sourcemap: true,
});
