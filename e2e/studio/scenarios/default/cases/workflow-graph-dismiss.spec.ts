import { expect, test } from '@playwright/test'
import { openInstalledStudio } from '../../installed-studio'

const runId = 'scheduled-report-graph-dismiss-fixture'

test('Graph drawer stays dismissed until a node is deliberately activated @S-021.12', async ({ page }) => {
  await page.route(`**/api/v1/projects/*/workflow/runs/${runId}`, route => route.fulfill({ json: {
    run: {
      id: runId,
      name: 'scheduled-report',
      version: 1,
      status: 'success',
      startedAt: '2026-12-15T09:00:00.000Z',
      finishedAt: '2026-12-15T09:00:04.000Z',
      durationMs: 4000,
      jobs: [{
        id: 'report',
        jobName: 'scheduled-report',
        status: 'success',
        steps: [
          { id: 'collect', name: 'Collect report data', status: 'success', durationMs: 1200, outputs: { stdout: 'Collected report data' }, spec: { id: 'collect', uses: 'builtin:shell' } },
          { id: 'render', name: 'Render scheduled report', status: 'success', durationMs: 1800, outputs: { stdout: 'Rendered report' }, spec: { id: 'render', uses: 'builtin:shell' } },
          { id: 'deliver', name: 'Deliver scheduled report', status: 'success', durationMs: 1000, outputs: { stdout: 'Delivered report' }, spec: { id: 'deliver', uses: 'builtin:shell' } },
        ],
      }],
    },
  } }))

  await openInstalledStudio(page, `/p/workflows/runs/${runId}`)
  await page.getByRole('tab', { name: 'Execution' }).click()
  await page.getByText('Graph', { exact: true }).click()

  const graph = page.getByRole('region', { name: /Execution graph for scheduled-report/ })
  const nodes = graph.locator('.react-flow__node')
  await expect(nodes).toHaveCount(3)
  const first = nodes.nth(0)
  await first.click()
  let drawer = page.getByRole('dialog')
  await expect(drawer).toBeVisible()
  await expect(drawer).toContainText('Collect report data')

  await drawer.getByRole('button', { name: /close/i }).click()
  await expect(drawer).toHaveCount(0)
  await page.waitForTimeout(700)
  await expect(drawer).toHaveCount(0)
  await graph.getByRole('button', { name: /zoom out/i }).click()
  await graph.getByRole('button', { name: /zoom in/i }).click()
  await expect(drawer).toHaveCount(0)

  await first.focus()
  await page.keyboard.press('Enter')
  drawer = page.getByRole('dialog')
  await expect(drawer).toContainText('Collect report data')
  await page.keyboard.press('Escape')
  await expect(drawer).toHaveCount(0)

  await nodes.nth(1).click()
  drawer = page.getByRole('dialog')
  await expect(drawer).toContainText('Render scheduled report')
  await page.locator('.ant-drawer-mask').click({ position: { x: 8, y: 8 } })
  await expect(drawer).toHaveCount(0)
  await page.waitForTimeout(700)
  await expect(drawer).toHaveCount(0)
})
