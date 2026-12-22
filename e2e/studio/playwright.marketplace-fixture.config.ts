import { defineConfig } from '@playwright/test'

// Use the existing local Studio server. Every API request is intercepted by the fixture.
process.env.GATEWAY_URL ??= 'http://localhost:3020'
process.env.KB_ACCESS_MODE ??= 'local'

export default defineConfig({
  testDir: './fixture-cases',
  testMatch: '**/*.spec.ts',
  grep: /@S-(?:182|342|362|363|395|397)\./,
  timeout: 45_000,
  use: { headless: true, serviceWorkers: 'block' },
})
