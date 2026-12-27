import { test, expect } from '@playwright/test'
import { openInstalledStudio } from '../../installed-studio'

const projectId = process.env.KB_STUDIO_PROJECT_ID
const runId = process.env.KB_STUDIO_PROJECT_A_HEALTHY_RUN_ID

test('seeded workflow run keeps progress context and recorded details across views @S-021.13 @S-021.14 @S-021.15', async ({ page }) => {
  test.skip(!projectId || !runId, 'Requires the successful workflow run fixture')
  await page.addInitScript(id => localStorage.setItem('kb-studio-active-project', id), projectId!)
  await openInstalledStudio(page, `/p/workflows/runs/${encodeURIComponent(runId!)}`)

  const header = page.getByLabel('Run header')
  await expect(header.getByRole('heading')).toBeVisible()
  await expect(header.getByText('SUCCESS', { exact: true })).toBeVisible()
  await expect(page.getByRole('progressbar', { name: 'Completed steps' })).toHaveCount(0)

  await page.getByRole('tab', { name: 'Execution' }).click()
  await expect(page.getByRole('tab', { name: 'Execution' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('radio', { name: 'Graph' })).toBeVisible()
  await header.getByRole('button', { name: 'Details' }).click()
  const details = page.getByRole('dialog', { name: 'Run details' })
  await expect(details).toBeVisible()
  await expect(details).toContainText(runId!)
  await expect(details.getByRole('button', { name: 'Copy Run ID' })).toBeVisible()
  await expect(details.getByRole('link', { name: 'Inspect run logs' })).toBeVisible()
  await details.getByRole('button', { name: 'Close' }).click()
  await expect(details).toHaveCount(0)
  await expect(page.getByRole('tab', { name: 'Execution' })).toHaveAttribute('aria-selected', 'true')
})
