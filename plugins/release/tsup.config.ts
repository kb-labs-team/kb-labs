import { createPluginConfig } from '@kb-labs/devkit/tsup/plugin';

export default createPluginConfig({
  entry: [
    'src/**/*.ts',
    'src/index.ts',
    'src/manifest.ts',
    'src/setup/handler.ts',
    'src/contracts/release.schema.ts',
    'src/cli/commands/**/*.ts',  // Auto-include all CLI commands
    'src/rest/handlers/**/*.ts', // Auto-include all REST handlers
  ],
});
