import { defineConfig } from 'tsup';
import nodePreset from '@kb-labs/devkit/tsup/node';

export default defineConfig({
  ...nodePreset,
  tsconfig: 'tsconfig.build.json',
  entry: [
    'src/**/*.ts',
    'src/index.ts',
    'src/manifest.ts',
    'src/lifecycle/index.ts',
    'src/lifecycle/setup.ts',
    'src/cli/index.ts',
    'src/cli/commands/**/*.ts',    // Auto-include all CLI commands
    'src/rest/handlers/**/*.ts',   // Auto-include all REST API handlers
  ],
  external: [
    '@kb-labs/sdk',
  ],
  dts: {
    entry: {
      index: 'src/index.ts',
      manifest: 'src/manifest.ts',
      'core/index': 'src/core/index.ts',
      'core/analyzer/index': 'src/core/analyzer/index.ts',
      'core/generator/index': 'src/core/generator/index.ts',
      'core/applier/index': 'src/core/applier/index.ts',
      'core/storage/index': 'src/core/storage/index.ts',
      'core/validator/index': 'src/core/validator/index.ts',
      'contracts/index': 'src/contracts/index.ts',
      'contracts/contract': 'src/contracts/contract.ts',
      'contracts/schema': 'src/contracts/schema.ts',
    },
    resolve: false,
    compilerOptions: { skipLibCheck: true },
  },
  clean: true,
  sourcemap: true,
});
