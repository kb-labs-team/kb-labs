import { test, expect, type Response } from '@playwright/test'
import { projectServicePath } from '@kb-labs/plugin-contracts/project-service-path'
import { openInstalledStudio } from '../../installed-studio'

function snapshot(response: Response, id: string, view: string) {
  return response.request().method() === 'POST'
    && new URL(response.url()).pathname === projectServicePath(id, 'rest', 'activity/activity.snapshot')
    && response.request().postDataJSON().view === view
}

const projectId = process.env.KB_STUDIO_PROJECT_ID
test('Activity history reads and renders from the live project service @S-354.1', async ({ page }) => {
  test.skip(!projectId, 'Requires a registered Studio project')
  await page.addInitScript(id => localStorage.setItem('kb-studio-active-project', id), projectId!)
  const responsePromise = page.waitForResponse(response => snapshot(response, projectId!, 'history'))
  await openInstalledStudio(page, '/p/activity')
  await page.getByRole('tab', { name: 'History' }).click()
  const response = await responsePromise
  expect(response.status()).toBe(200)
  const envelope = await response.json() as { data?: { records?: Array<{ recordType: string; id: string; parentId?: string; summary?: string; title?: string }> } }
  const records = envelope.data?.records
  expect(Array.isArray(records)).toBe(true)
  await expect(page.getByRole('heading', { name: 'Activity', exact: true })).toBeVisible()
  if (records!.length === 0) {
    await expect(page.getByText('No activity to show.', { exact: true })).toBeVisible()
  } else {
    const first = records!.find(item => !item.parentId || !records!.some(parent => parent.id === item.parentId))!
    const visibleLabel = first.recordType === 'activity' ? first.title : first.summary
    expect(visibleLabel).toBeTruthy()
    const history = page.getByLabel('Activity history', { exact: true })
    await history.getByText(visibleLabel!, { exact: true }).first().click()
    await expect(page.getByRole('heading', { name: visibleLabel!, exact: true })).toBeVisible()
  }
})

test('Activity loads the selected project after switching scope @S-354.5', async ({ page }) => {
  const otherId = process.env.KB_STUDIO_PROJECT_B_ID
  const otherName = process.env.KB_STUDIO_PROJECT_B_NAME
  test.skip(!projectId || !otherId || !otherName, 'Requires two registered Studio projects')
  await page.addInitScript(id => localStorage.setItem('kb-studio-active-project', id), projectId!)
  await openInstalledStudio(page, '/p/activity')
  await page.getByRole('tab', { name: 'History' }).click()
  await page.getByRole('button', { name: /Active project:/ }).click()
  const next = page.waitForResponse(response => snapshot(response, otherId!, 'history'))
  await page.getByRole('menuitem', { name: otherName!, exact: true }).click()
  expect((await next).status()).toBe(200)
  await expect(page.getByRole('button', { name: 'Active project: ' + otherName })).toBeVisible()
  await expect(page.getByLabel('Activity history', { exact: true })).toBeVisible()
  await expect(page.getByLabel('Activity details')).toHaveCount(0)
})
