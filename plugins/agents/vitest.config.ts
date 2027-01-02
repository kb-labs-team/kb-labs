import { defineConfig } from 'vitest/config';
import baseConfig from '@kb-labs/devkit/vitest/node';

const sharedDir = new URL('./src/shared/', import.meta.url).pathname;
const domainDir = new URL('./src/domain/', import.meta.url).pathname;
const applicationDir = new URL('./src/application/', import.meta.url).pathname;
const infraDir = new URL('./src/infra/', import.meta.url).pathname;

export default defineConfig({
  ...baseConfig,
  test: {
    ...baseConfig.test,
    globals: true,
    environment: 'node',
    testTimeout: 60_000,
    setupFiles: ['./tests/vitest-setup.ts'],
    include: [
      'tests/**/*.{test,spec}.ts',
      'src/**/*.test.ts',
      'src/studio/**/*.test.tsx',
      'src/__tests__/**/*.{test,spec}.ts',
      'src/studio/**/__tests__/*.{test,spec}.{ts,tsx}',
      'src/core/execution/__tests__/*.{test,spec}.ts',
      'src/rest/__tests__/*.{test,spec}.ts',
    ]
  },
  resolve: {
    alias: {
      '@app/shared': sharedDir + 'index.ts',
      '@app/shared/*': sharedDir + '*',
      '@app/domain': domainDir + 'index.ts',
      '@app/domain/*': domainDir + '*',
      '@app/application': applicationDir + 'index.ts',
      '@app/application/*': applicationDir + '*',
      '@app/infra': infraDir + 'index.ts',
      '@app/infra/*': infraDir + '*'
    }
  }
});
