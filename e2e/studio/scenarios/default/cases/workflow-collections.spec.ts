import { test, expect } from '@playwright/test'
import { openInstalledStudio } from '../../installed-studio'

test.beforeEach(async ({ page }) => {
  const projectId = process.env.KB_STUDIO_PROJECT_ID ?? process.env.KB_PROJECT_ID
  test.skip(!projectId, 'Requires a registered workflow project')
  await page.addInitScript(id => localStorage.setItem('kb-studio-active-project', id), projectId!)
})

test('workflow catalog search preserves source, ID, detail, and run action @S-352.7', async ({ page }) => {
  await openInstalledStudio(page, '/p/workflows/definitions')
  await expect(page.getByRole('heading', { name: 'Workflow Definitions' })).toBeVisible({ timeout: 20_000 })
  const workflowLink = page.getByRole('table').getByRole('link').first()
  await expect(workflowLink).toBeVisible()
  const workflowName = (await workflowLink.innerText()).trim()
  await page.getByRole('textbox', { name: 'Search workflows' }).fill(workflowName)
  const row = page.getByRole('row').filter({ hasText: workflowName })
  await expect(row).toBeVisible()
  await expect(row.getByRole('link')).toHaveAttribute('href', /\/p\/workflows\/definitions\//)
  await page.getByRole('textbox', { name: 'Search workflows' }).fill('no matching workflow for this query')
  await expect(row).toHaveCount(0)
  await page.getByRole('textbox', { name: 'Search workflows' }).clear()
  await expect(row).toBeVisible()
  await row.getByRole('link').click()
  await expect(page).toHaveURL(/\/p\/workflows\/definitions\/.+$/)
  await expect(page.getByRole('heading', { name: workflowName, exact: true })).toBeVisible()
  await page.goBack()
  const restored = page.getByRole('row').filter({ hasText: workflowName })
  await restored.getByRole('button', { name: 'Run' }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await expect(page.getByRole('heading', { name: new RegExp(`Run Workflow: ${workflowName}`) })).toBeVisible()
})

test('background jobs expose the live service state and readable job identity @S-352.8', async ({ page }) => {
  await openInstalledStudio(page, '/p/workflows/jobs')
  await expect(page.getByRole('heading', { name: 'Background Jobs' })).toBeVisible()
  await expect(page.getByRole('table')).toBeVisible()
  const nextPage = page.getByRole('button', { name: /next page/i })
  await expect(nextPage).toHaveCount(0)
})

test('workflow schedules show the live schedule collection @S-352.9', async ({ page }) => {
  await openInstalledStudio(page, '/p/workflows/triggers?tab=schedules')
  await expect(page.getByRole('heading', { name: 'Triggers' })).toBeVisible()
  await expect(page.getByRole('tab', { name: 'Schedules' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('tabpanel')).toBeVisible()
})

test('workflow runs retain the existing view selector and status filter @S-352.6', async ({ page }) => {
  await openInstalledStudio(page, '/p/workflows/runs')
  await expect(page.getByRole('heading', { name: 'Workflow Runs' })).toBeVisible()
  await expect(page.getByRole('radio', { name: 'Triage' })).toBeChecked()
  await page.getByText('Board', { exact: true }).click()
  await expect(page.getByRole('radio', { name: 'Board' })).toBeChecked()
  await page.getByText('Table', { exact: true }).click()
  await expect(page.getByRole('radio', { name: 'Table' })).toBeChecked()
  const statusFilter = page.getByRole('combobox').first()
  await statusFilter.click()
  const filtered = page.waitForResponse(response => {
    const url = new URL(response.url())
    return url.pathname.endsWith('/workflow/runs') && url.searchParams.get('status') === 'success'
  })
  await page.getByText('Success', { exact: true }).last().click()
  expect((await filtered).status()).toBe(200)
})
