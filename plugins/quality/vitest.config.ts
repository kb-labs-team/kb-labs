import { defineConfig } from 'vitest/config';
import baseConfig from '@kb-labs/devkit/vitest/node';

export default defineConfig({
  ...baseConfig,
  test: {
    ...baseConfig.test,
    globals: true,
    environment: 'node',
    setupFiles: ['tests/entry/setup.ts'],
    include: ['tests/**/*.{test,spec}.ts', 'src/studio/**/__tests__/*.{test,spec}.{ts,tsx}']
  },
});
