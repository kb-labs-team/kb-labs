import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './fixture-cases',
  testMatch: '**/projects.spec.ts',
  use: { headless: true, serviceWorkers: 'block' },
})
