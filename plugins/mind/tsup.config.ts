import { defineConfig } from 'tsup';
import nodePreset from '@kb-labs/devkit/tsup/node';

export default defineConfig({
  ...nodePreset,
  tsconfig: 'tsconfig.build.json',
  entry: [
    'src/**/*.ts',
    'src/index.ts',
    'src/manifest.ts',
    'src/cli/commands/**/*.ts',
    'src/rest/handlers/**/*.ts',
  ],
  external: [
    '@kb-labs/sdk',
  ],
  dts: {
    entry: {
      index: 'src/index.ts',
      manifest: 'src/manifest.ts',
      'core/index': 'src/core/index.ts',
      'core/testing': 'src/core/testing.ts',
      'contracts/index': 'src/contracts/index.ts',
    },
    resolve: false,
    compilerOptions: { skipLibCheck: true },
  },
  clean: true,
  sourcemap: true,
});
