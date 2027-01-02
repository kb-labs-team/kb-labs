import { defineConfig } from 'tsup';
import nodePreset from '@kb-labs/devkit/tsup/node';

export default defineConfig({
  ...nodePreset,
  tsconfig: 'tsconfig.build.json',
  entry: {
    index: 'src/index.ts',
    catalog: 'src/catalog.ts',
    canvas: 'src/canvas.ts',
    code: 'src/code.ts',
  },
  dts: { resolve: true },
  treeshake: false,
});
