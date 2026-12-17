import { test, expect } from '@playwright/test'
import { marketplaceFixture, projectA, projectB } from '../fixtures/marketplace'

test('Switch, rename and control a registered project @S-124.15 @S-124.16 @S-124.17', async ({ page }) => {
  await marketplaceFixture(page)
  const entries = [projectA, projectB].map((p, index) => ({
    ...p, name: index ? 'Docs' : 'Studio', path: '/work/' + p.id, pathExists: true, declaration: 'present',
    runtime: { state: index ? 'stopped' : 'ready', restarts: 0, keptRunningSchedules: index ? 0 : 2 },
  }))
  const calls: string[] = []
  await page.route(/\/api\/v1\/(projects|project-management\/project-b\/(rename|restart|start))$/, async route => {
    const action = route.request().url().split('/').pop()
    if (action === 'projects') return route.fulfill({ json: { ok: true, data: entries } })
    expect(route.request().method()).toBe('POST')
    calls.push(String(action))
    if (action === 'rename') entries[1].name = route.request().postDataJSON().name
    else entries[1].runtime.state = 'ready'
    return route.fulfill({ json: { ok: true, data: entries[1] } })
  })
  await page.goto('http://localhost:3020/projects')
  const table = page.getByRole('table', { name: 'Registered projects' })
  await expect(table).toBeVisible()
  await page.setViewportSize({ width: 800, height: 600 })
  const row = table.getByRole('row').filter({ hasText: '/work/project-b' })
  await row.getByRole('button', { name: 'Switch' }).click()
  await expect(row).toContainText('Current')
  await page.reload()
  await expect(row).toContainText('Current')
  const menu = row.getByRole('button', { name: /Actions/ })
  await menu.click()
  await page.getByRole('menuitem', { name: 'Rename' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('textbox').fill(' ')
  await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled()
  await dialog.getByRole('textbox').fill('Manual')
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(row).toContainText('Manual')
  await page.reload()
  await expect(page.getByRole('button', { name: 'Active project: Manual' })).toBeVisible()
  await menu.click()
  await page.getByRole('menuitem', { name: 'Start', exact: true }).click()
  await expect(row).toContainText('Running')
  for (const button of ['Cancel', 'Restart']) {
    await menu.click()
    await page.getByRole('menuitem', { name: 'Restart' }).click()
    await dialog.getByRole('button', { name: button }).click()
    await expect(dialog).toBeHidden()
  }
  expect(calls).toEqual(['rename', 'start', 'restart'])
})
