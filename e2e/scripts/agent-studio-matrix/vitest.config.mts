import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const workspace = (path: string) => fileURLToPath(new URL('../../../' + path, import.meta.url));

// This cross-package experiment stays outside the production agent and the default test suite.
export default defineConfig({
  root: workspace('e2e/scripts/agent-studio-matrix'),
  test: { include: ['matrix.live.ts'], fileParallelism: false, maxWorkers: 1 },
  resolve: {
    alias: [
      { find: /^fastify$/, replacement: workspace('services/gateway/app/node_modules/fastify/fastify.js') },
      { find: /^@kb-labs\/core-platform$/, replacement: workspace('core/platform/dist/index.js') },
      { find: /^@kb-labs\/core-platform\/(inmemory|noop)$/, replacement: workspace('core/platform/dist/$1/index.js') },
      { find: '@kb-labs/core-registry', replacement: workspace('core/registry/dist/index.js') },
      { find: '@kb-labs/core-runtime', replacement: workspace('core/runtime/dist/index.js') },
      { find: '@kb-labs/gateway-auth', replacement: workspace('services/gateway/auth/src/index.ts') },
      { find: '@kb-labs/core-contracts', replacement: workspace('core/contracts/src/index.ts') },
      { find: '@kb-labs/scaffold/preview', replacement: workspace('cli/scaffold/entry/src/preview.ts') },
      { find: '@kb-labs/shared-testing', replacement: workspace('shared/testing/dist/index.js') },
    ],
  },
});
