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
  // Roll up declarations only for published package exports + manifest to avoid
  // duplicating the full type graph across 150+ internal handler entry points
  // (which OOMs tsup's DTS worker under default Node heap limits).
  dts: {
    entry: [
      'src/index.ts',
      'src/changelog/index.ts',
      'src/checks/index.ts',
      'src/contracts/index.ts',
      'src/core/index.ts',
      'src/manifest.ts',
    ],
    resolve: false,
    skipLibCheck: true,
  },
  tsconfig: "tsconfig.build.json", // Use build-specific tsconfig without paths
});

