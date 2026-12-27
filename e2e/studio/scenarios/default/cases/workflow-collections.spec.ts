import { test, expect } from '@playwright/test'
import { connectToInstalledStudio } from '../../installed-studio'

const studio = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:3020').replace(/\/+$/, '')
const workflows = [
  { id: 'journey-hello', name: 'Journey Hello', description: 'Sends a friendly greeting.', source: 'standalone', status: 'active', version: '1.2.0', updatedAt: '2026-01-01T00:00:00Z', inputs: { message: { type: 'string', required: true } } },
  { id: 'plugin:release:nightly', name: 'Nightly Release', description: 'Builds a release candidate.', source: 'plugin', pluginId: 'release-plugin', status: 'active', version: '2.0.0', inputs: {} },
]
const runs = [{ id: 'run-success-001', name: 'Journey Hello', version: '1.2.0', status: 'success', jobs: [], trigger: { actor: 'test-user' }, startedAt: '2026-01-01T00:00:00Z', finishedAt: '2026-01-01T00:00:08Z' }]
const longError = 'Registry upload failed: ' + 'request-context-'.repeat(30)
runs.push({ id: 'run-failure-002', name: 'Release Failure', version: '1.2.0', status: 'failed', trigger: { actor: 'test-user' }, startedAt: '2026-01-01T00:00:00Z', finishedAt: '2026-01-01T00:00:08Z', jobs: [], result: { error: { message: longError } } } as typeof runs[number])
const jobs = [{ id: 'job-1234567890abcdef', type: 'release:publish', status: 'failed', createdAt: '2026-01-01T00:00:00Z', startedAt: '2026-01-01T00:01:00Z', finishedAt: '2026-01-01T00:02:30Z', attempt: 2, maxRetries: 4, error: 'Registry upload failed after retries. Request ID: req-123. Check the registry credentials and network connection.' }]
const crons = [
  { id: 'nightly-release', source: 'user', schedule: '0 2 * * *', timezone: 'Europe/Moscow', target: { workflow: 'journey-hello' }, enabled: true, lastRun: { id: 'run-1', status: 'failed', time: '2026-01-01T00:00:00Z' }, nextFireAt: '2026-01-02T23:00:00Z' },
  { id: 'plugin:release:nightly', source: 'plugin', schedule: '15 * * * *', timezone: 'UTC', target: { handler: 'release:publish' }, enabled: false },
]

async function resolveRealProjectId(page: import('@playwright/test').Page): Promise<string | undefined> {
  const fromEnv = process.env.KB_PROJECT_ID || process.env.KB_STUDIO_PROJECT_ID
  if (fromEnv) return fromEnv
  const res = await page.request.get(`${studio}/api/v1/projects`)
  if (!res.ok()) return undefined
  const body = await res.json() as { data?: Array<{ id?: string }>; projects?: Array<{ id?: string }> }
  return body.data?.[0]?.id ?? body.projects?.[0]?.id
}

async function openProjectStudio(page: import('@playwright/test').Page) {
  await connectToInstalledStudio(page.request)
  const realProjectId = await resolveRealProjectId(page)
  await page.addInitScript(() => localStorage.setItem('kb-studio-active-project', 'project-a'))
  await page.route('**/api/**', async (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (path === '/api/v1/projects') {
      const project = { id: 'project-a', name: 'Project A', status: 'active', declaration: 'present', pathExists: true, addedAt: '2026-01-01T00:00:00Z', lastUsedAt: null, path: '/workspace/project-a', stateDir: '/state/project-a', runtime: { state: 'ready', restarts: 0, keptRunningSchedules: 0 } }
      return route.fulfill({ json: { ok: true, data: [project] } })
    }
    if ((path === '/api/v1/projects/project-a/rest/studio/registry' || path.startsWith('/api/v1/projects/project-a/rest/plugins/')) && realProjectId) {
      const realUrl = request.url().replace('/projects/project-a/', `/projects/${encodeURIComponent(realProjectId)}/`)
      try {
        const upstream = await route.fetch({ url: realUrl })
        return route.fulfill({ response: upstream })
      } catch {
        return
      }
    }
    if (!request.url().includes('/projects/project-a/workflow/')) return route.continue()
    const data = path.endsWith('/workflows') ? { workflows }
      : path.endsWith('/crons') ? { crons }
        : path.endsWith('/jobs') ? { jobs }
          : path.endsWith('/runs') ? { runs: runs.filter(run => !new URL(route.request().url()).searchParams.get('status') || run.status === new URL(route.request().url()).searchParams.get('status')), total: runs.length }
            : path.includes('/workflows/journey-hello') ? workflows[0]
              : { runs: [] }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, data }) })
  })
  await page.goto(`${studio}/p/workflows/definitions`)
  await expect(page.getByRole('heading', { name: 'Workflow Definitions' })).toBeVisible({ timeout: 20_000 })
}

test('workflow catalog search preserves source, ID, detail, and run action @S-352.7', async ({ page }) => {
  await openProjectStudio(page)
  const row = page.getByRole('row').filter({ hasText: 'Journey Hello' })
  await expect(row.getByRole('link', { name: 'Journey Hello' })).toHaveAttribute('href', '/p/workflows/definitions/journey-hello')
  await expect(row).toContainText('Standalone')
  await expect(row).toContainText('Sends a friendly greeting.')
  await page.getByRole('textbox', { name: 'Search workflows' }).fill('plugin:release:nightly')
  await expect(page.getByRole('row').filter({ hasText: 'Nightly Release' })).toBeVisible()
  await expect(page.getByRole('row').filter({ hasText: 'Journey Hello' })).toHaveCount(0)
  await page.getByRole('textbox', { name: 'Search workflows' }).fill('no matching workflow')
  await expect(page.getByRole('link', { name: 'Journey Hello' })).toHaveCount(0)
  await expect(page.getByRole('link', { name: 'Nightly Release' })).toHaveCount(0)
  await page.getByRole('textbox', { name: 'Search workflows' }).clear()
  await row.getByRole('link', { name: 'Journey Hello' }).click()
  await expect(page).toHaveURL(/\/p\/workflows\/definitions\/journey-hello$/)
  await expect(page.getByRole('heading', { name: 'Journey Hello' })).toBeVisible()
  await page.goto(`${studio}/p/workflows/definitions`)
  await row.getByRole('button', { name: 'Run' }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await expect(page.getByText('Run Workflow: Journey Hello')).toBeVisible()
})

test('background jobs expose readable identity and expandable full diagnostics without pagination @S-352.8', async ({ page }) => {
  await openProjectStudio(page)
  await page.goto(`${studio}/p/workflows/jobs`)
  await expect(page.getByRole('heading', { name: 'Background Jobs' })).toBeVisible()
  const row = page.getByRole('row').filter({ hasText: 'release:publish' })
  await expect(row).toBeVisible()
  await expect(row).toContainText('Failed')
  await row.getByRole('button', { name: 'release:publish' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('Request ID: req-123')
  await expect(dialog).toContainText('job-1234567890abcdef')
  await expect(page.getByRole('button', { name: /next page/i })).toHaveCount(0)
})

test('workflow schedules distinguish enabled state and last result with timezone and read-only source @S-352.9', async ({ page }) => {
  await openProjectStudio(page)
  await page.goto(`${studio}/p/workflows/crons`)
  await expect(page).toHaveURL(/\/p\/workflows\/triggers\?tab=schedules$/)
  await expect(page.getByRole('heading', { name: 'Triggers' })).toBeVisible()
  await expect(page.getByRole('tab', { name: 'Schedules' })).toHaveAttribute('aria-selected', 'true')
  const userItem = page.getByRole('listitem').filter({ hasText: 'Europe/Moscow' })
  await expect(userItem).toContainText('Every day at 02:00')
  await expect(userItem).toContainText('Europe/Moscow')
  await expect(userItem).toContainText('Last run failed')
  await expect(userItem.getByRole('link', { name: /Last: Failed/i })).toBeVisible()
  const pluginItem = page.getByRole('listitem').filter({ hasText: 'UTC' })
  await expect(pluginItem).toContainText('Paused')
  await expect(pluginItem).toContainText('No run yet')
})

test('workflow runs retain the existing view selector and status filter @S-352.6', async ({ page }) => {
  await openProjectStudio(page)
  await page.goto(`${studio}/p/workflows/runs`)
  await expect(page.getByRole('heading', { name: 'Workflow Runs' })).toBeVisible()
  await expect(page.getByRole('radio', { name: 'Triage' })).toBeChecked()
  await page.getByText('Board', { exact: true }).click()
  await expect(page.getByRole('radio', { name: 'Board' })).toBeChecked()
  await page.getByText('Table', { exact: true }).click()
  await expect(page.getByRole('radio', { name: 'Table' })).toBeChecked()
  const statusFilter = page.getByRole('combobox').first()
  await statusFilter.click()
  await page.getByText('Success', { exact: true }).last().click()
  const runRow = page.getByRole('row').filter({ hasText: 'Journey Hello' })
  await expect(runRow).toBeVisible()
  await expect(runRow).toContainText('v1.2.0')
  await page.getByRole('button', { name: 'Run Workflow' }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.getByRole('dialog').getByRole('combobox').click()
  await page.getByText('Journey Hello', { exact: true }).last().click()
  await expect(page.getByText('Run Workflow: Journey Hello')).toBeVisible()
})


test('board cards contain long diagnostics and remain keyboard navigable @S-352.6', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 780 })
  await openProjectStudio(page)
  await page.goto(`${studio}/p/workflows/runs`)
  await page.getByText('Board', { exact: true }).click()
  const card = page.getByRole('button', { name: /Release Failure/ })
  await expect(card).toBeVisible()
  await expect(card).toContainText(longError)
  const size = await card.evaluate(element => ({ width: element.clientWidth, scroll: element.scrollWidth }))
  expect(size.width).toBeLessThanOrEqual(320)
  expect(size.scroll).toBeLessThanOrEqual(size.width)
  await card.focus()
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/\/p\/workflows\/runs\/run-failure-002$/)
})
