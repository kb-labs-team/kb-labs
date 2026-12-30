import { defineConfig } from 'tsup';
import nodePreset from '@kb-labs/devkit/tsup/node';

export default defineConfig({
  ...nodePreset,
  entry: {
    index: 'src/index.ts',
  },
  format: ['esm', 'cjs'],
  shims: true,
  tsconfig: 'tsconfig.build.json',
  dts: {
    resolve: true,
    entry: {
      index: 'src/index.ts',
    },
  },
  external: [
    /^@kb-labs\/.*/,
  ],
});
