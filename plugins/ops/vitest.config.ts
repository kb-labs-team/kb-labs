import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    // The MCP manifest test only needs the schema generator. Affected CI skips the CLI build.
    alias: [{
      find: /^@kb-labs\/cli-commands$/,
      replacement: fileURLToPath(new URL('../../cli/commands/src/presentation/schema-generator.ts', import.meta.url)),
    }],
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
});
