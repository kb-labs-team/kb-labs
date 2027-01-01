import { defineConfig } from 'tsup';
import nodePreset from '@kb-labs/devkit/tsup/node';

export default defineConfig({
  ...nodePreset,
  tsconfig: 'tsconfig.json',
  entry: ['src/index.ts', 'src/manifest.ts'],
  dts: { resolve: true },
});
