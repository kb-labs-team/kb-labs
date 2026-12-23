import { defineConfig } from 'tsup';
import nodePreset from '@kb-labs/devkit/tsup/node';

export default defineConfig({
  ...nodePreset,
  tsconfig: 'tsconfig.build.json',
  entry: ['src/**/*.ts'],
  external: ['@kb-labs/sdk', '@kb-labs/sdk/studio'],
  dts: { resolve: false, skipLibCheck: true },
  clean: true,
  sourcemap: true,
});
