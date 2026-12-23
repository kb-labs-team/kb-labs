import { defineConfig } from '@playwright/test'
import path from 'path'

// Each domain writes its own checklist into report/CHECKLIST.md
process.env.CHECKLIST_OUT ??= path.join(__dirname, 'report', 'CHECKLIST.md')
process.env.FLAKY_REPORT_OUT ??= path.join(__dirname, 'flaky-report.json')

export default defineConfig({
  testDir: './scenarios',
  testMatch: '**/cases/**/*.spec.ts',
  testIgnore: ['**/live-auth-adapters-and-rbac.spec.ts'],
  timeout: 30_000,
  retries: process.env.CI ? 2 : 0,
  reporter: [
    ['list'],
    ['html', { outputFolder: 'report', open: 'never' }],
    ['@kb-labs/e2e-shared/reporter.js'],
    ['@kb-labs/e2e-shared/flaky-reporter.js', { suite: 'studio' }],
  ],
  use: { actionTimeout: 10_000 },
})
