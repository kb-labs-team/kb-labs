import { expect, test } from '@playwright/test'
import { GATEWAY } from '@kb-labs/e2e-shared/urls.js'

const projectId = process.env.KB_PROJECT_ID
const runId = process.env.KB_ACTIVITY_REFERENCE_RUN_ID
const stepId = process.env.KB_ACTIVITY_REFERENCE_STEP_ID
const childId = process.env.KB_ACTIVITY_REFERENCE_CHILD_ID
const sessionId = process.env.KB_ACTIVITY_REFERENCE_SESSION_ID

// Use a disposable registered local project with a completed Workflow run.
// The selected step must be named "Prepare report" and have an activity.
// Create a child of that step's activity titled "Session reference verification"
// with "Open agent session" and "Missing agent session" references. The first
// must point to an existing Agents session named "Reference test", and the
// second to a nonexistent session. Pass the resulting IDs through the variables above.
test('Workflow step opens a child session and returns to the step @S-361.7', async ({ page }) => {
  test.skip(!projectId || !runId || !stepId || !childId || !sessionId || (process.env.KB_ACCESS_MODE ?? 'local') !== 'local', 'Requires a registered project with a workflow and session reference fixture')
  test.setTimeout(120_000)
  await page.addInitScript(id => localStorage.setItem('kb-studio-active-project', id), projectId!)
  await page.goto(GATEWAY + '/p/workflows/runs/' + encodeURIComponent(runId!) + '?stepId=' + encodeURIComponent(stepId!))
  const drawer = page.getByRole('dialog')
  await expect(drawer).toBeVisible({ timeout: 30_000 })
  await drawer.getByRole('link', { name: 'Open activity' }).click()
  await expect(page.getByRole('heading', { name: 'Prepare report' })).toBeVisible()
  await page.getByRole('button', { name: 'Expand Prepare report' }).click()
  const child = page.getByRole('button', { name: /^Session reference verification/ })
  await expect(child).toHaveCount(1)
  await child.click()
  await expect(page).toHaveURL(new RegExp('record=' + childId!))
  await page.getByRole('button', { name: 'Missing agent session' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'No authorized reference handler is available' })).toBeVisible()
  await page.getByRole('button', { name: 'Open agent session' }).click()
  await expect(page).toHaveURL(new RegExp('/p/agent\\?session=' + sessionId!))
  await expect(page.getByRole('button', { name: 'Reference test' })).toBeVisible({ timeout: 30_000 })
  await page.goBack()
  await expect(page.getByRole('heading', { name: 'Session reference verification' })).toBeVisible()
  await page.getByRole('button', { name: 'Parent activity' }).click()
  await page.getByRole('button', { name: 'Prepare report', exact: true }).click()
  await expect(drawer).toContainText('Prepare report')
  await expect(drawer.getByRole('link', { name: 'Open activity' })).toBeVisible()
})
