import { defineConfig } from 'tsup';
import nodePreset from '@kb-labs/devkit/tsup/node';

export default defineConfig([
  {
    ...nodePreset,
    tsconfig: 'tsconfig.build.json',
    entry: ['src/index.ts', 'src/kv.ts', 'src/vector-store.ts'],
    splitting: true,
    clean: true,
    dts: true,
  },
  {
    ...nodePreset,
    tsconfig: 'tsconfig.build.json',
    entry: ['src/manifest.ts'],
    splitting: false,
    clean: false,
    dts: true,
  },
]);
