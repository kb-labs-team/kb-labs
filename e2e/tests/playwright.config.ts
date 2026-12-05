import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './specs',
  timeout: 30_000,
  retries: 1,
  reporter: [
    ['list'],
    ['html', { outputFolder: 'report', open: 'never' }],
    ['./reporters/checklist-reporter.ts'],
  ],
  projects: [
    { name: 'services',     testMatch: 'specs/services/**/*.spec.ts' },
    { name: 'platform',     testMatch: 'specs/platform/**/*.spec.ts' },
    { name: 'workflows',    testMatch: 'specs/workflows/**/*.spec.ts' },
    { name: 'adapters',     testMatch: 'specs/adapters/**/*.spec.ts' },
  ],
  use: { actionTimeout: 10_000 },
})
