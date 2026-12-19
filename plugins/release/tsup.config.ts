import { defineConfig } from 'tsup';
import nodePreset from '@kb-labs/devkit/tsup/node';

export default defineConfig({
  ...nodePreset,
  entry: [
    'src/**/*.ts',
    'src/index.ts',
    'src/manifest.ts',
    'src/setup/handler.ts',
    'src/contracts/release.schema.ts',
    'src/cli/commands/**/*.ts',  // Auto-include all CLI commands
    'src/rest/handlers/**/*.ts', // Auto-include all REST handlers
  ],
  tsconfig: "tsconfig.build.json", // Use build-specific tsconfig without paths
  dts: {
    entry: {
      index: 'src/index.ts',
      'changelog/index': 'src/changelog/index.ts',
      'checks/index': 'src/checks/index.ts',
      'contracts/index': 'src/contracts/index.ts',
      'core/index': 'src/core/index.ts',
    },
    resolve: false,
    compilerOptions: { skipLibCheck: true },
  },
});

