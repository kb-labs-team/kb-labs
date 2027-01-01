import { createPluginConfig } from '@kb-labs/devkit/tsup/plugin';

export default createPluginConfig({
  entry: [
    'src/index.ts',
    'src/manifest.ts',
    'src/contracts/index.ts',
    'src/core/index.ts',
    'src/history/index.ts',
    'src/kernel/index.ts',
    'src/mcp/index.ts',
    'src/runtime/index.ts',
    'src/sdk/index.ts',
    'src/sdk/testing.ts',
    'src/store/index.ts',
    'src/tools/index.ts',
    'src/tools/tools/search/search.ts',
    'src/tracing/index.ts',
    'src/cli/commands/**/*.ts',   // Auto-include all CLI commands
    'src/rest/handlers/**/*.ts',  // Auto-include all REST handlers
    '!src/**/*.test.ts',          // Exclude colocated unit tests
    '!src/**/*.spec.ts',
    'src/rest/schemas/**/*.ts',   // Auto-include all REST schemas
    'src/ws/**/*.ts',             // Auto-include all WebSocket handlers
    'src/studio/widgets/**/*.tsx', // Auto-include all Studio widgets
  ],
  external: ['react', 'react-dom'],
  esbuildOptions(options) {
    options.loader = { ...options.loader, '.md': 'text' };
    options.jsx = 'automatic';
    return options;
  },
});
