import { test, expect, type Page } from '@playwright/test'
import { connectToInstalledStudio } from '../../installed-studio'

const studio = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:3020').replace(/\/+$/, '')
const workflow = { id: 'launch-check', name: 'Launch Check', source: 'standalone', inputs: { message: { type: 'string', required: true } } }
const project = { id: 'project-a', name: 'Project A', status: 'active', declaration: 'present', pathExists: true, addedAt: '2026-01-01T00:00:00Z', lastUsedAt: null, path: '/workspace/project-a', stateDir: '/state/project-a', runtime: { state: 'ready', restarts: 0, keptRunningSchedules: 0 } }

async function resolveRealProjectId(page: Page): Promise<string | undefined> {
  const fromEnv = process.env.KB_PROJECT_ID || process.env.KB_STUDIO_PROJECT_ID
  if (fromEnv) return fromEnv
  const res = await page.request.get(`${studio}/api/v1/projects`)
  if (!res.ok()) return undefined
  const body = await res.json() as { data?: Array<{ id?: string }>; projects?: Array<{ id?: string }> }
  return body.data?.[0]?.id ?? body.projects?.[0]?.id
}

async function setup(page: Page, launch: (attempt: number) => Promise<{ status: number; body: object }>, detailGate?: Promise<void>) {
  await connectToInstalledStudio(page.request)
  const realProjectId = await resolveRealProjectId(page)
  let attempts = 0
  await page.addInitScript(() => localStorage.setItem('kb-studio-active-project', 'project-a'))
  await page.route('**/api/**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (path === '/api/v1/projects') return route.fulfill({ json: { ok: true, data: [project] } })
    if ((path === '/api/v1/projects/project-a/rest/studio/registry' || path.startsWith('/api/v1/projects/project-a/rest/plugins/')) && realProjectId) {
      const realUrl = request.url().replace('/projects/project-a/', `/projects/${encodeURIComponent(realProjectId)}/`)
      try {
        const upstream = await route.fetch({ url: realUrl })
        return route.fulfill({ response: upstream })
      } catch {
        return
      }
    }
    if (!path.includes('/projects/project-a/workflow/')) return route.continue()
    if (request.method() !== 'GET') {
      if (request.method() !== 'POST' || !path.endsWith('/workflows/launch-check/runs')) return route.abort()
      const response = await launch(++attempts)
      return route.fulfill({ status: response.status, json: response.body })
    }
    if (path.endsWith('/runs/accepted-run')) {
      await detailGate
      return route.fulfill({ json: { ok: true, data: { run: { id: 'accepted-run', name: workflow.name, version: '1.0.0', status: 'queued', jobs: [], trigger: {}, queuedAt: '2026-01-01T00:00:00Z' } } } })
    }
    const data = path.endsWith('/workflows') ? { workflows: [workflow] }
      : path.endsWith('/workflows/launch-check') ? workflow
        : { runs: [], total: 0 }
    return route.fulfill({ json: { ok: true, data } })
  })
  return () => attempts
}

async function openForm(page: Page, origin: 'runs' | 'definitions' | 'detail') {
  await connectToInstalledStudio(page.request)
  const path = origin === 'detail' ? '/p/workflows/definitions/launch-check' : `/p/workflows/${origin}`
  await page.goto(`${studio}${path}`)
  if (origin === 'runs') {
    await page.getByRole('button', { name: 'Run Workflow' }).click()
    await page.getByRole('dialog').getByRole('combobox').click()
    await page.getByText('Launch Check', { exact: true }).last().click()
  } else {
    await page.getByRole('button', { name: /Run$/ }).first().click()
  }
  await page.getByLabel('message').fill('hello')
}

for (const origin of ['runs', 'definitions', 'detail'] as const) {
  test(`launch from ${origin} stays pending and opens the accepted run @S-022.6`, async ({ page }) => {
    let releaseLaunch!: () => void
    let releaseDetail!: () => void
    const launchGate = new Promise<void>(resolve => { releaseLaunch = resolve })
    const detailGate = new Promise<void>(resolve => { releaseDetail = resolve })
    const attempts = await setup(page, async () => {
      await launchGate
      return { status: 200, body: { ok: true, data: { runId: 'accepted-run', status: 'queued' } } }
    }, detailGate)
    try {
      await openForm(page, origin)
      const dialog = page.getByRole('dialog')
      await dialog.getByRole('button', { name: /Run$/ }).click()
      await expect(dialog.getByRole('button', { name: 'Starting…' })).toBeDisabled()
      await page.keyboard.press('Escape')
      await page.keyboard.press('Enter')
      await expect(dialog).toBeVisible()
      await expect.poll(attempts).toBe(1)
      releaseLaunch()
      await expect(page).toHaveURL(/\/p\/workflows\/runs\/accepted-run$/)
      await expect(page.getByRole('heading', { name: 'Launch Check', exact: true })).toBeVisible()
      await expect(page.getByText(/prepar/i).first()).toBeVisible()
      await expect(page.getByText(/run not found/i)).toHaveCount(0)
      expect(attempts()).toBe(1)
    } finally { releaseLaunch(); releaseDetail() }
  })
}

test('rejected launch preserves inputs and allows a successful retry @S-022.7', async ({ page }) => {
  const attempts = await setup(page, async attempt => attempt === 1
    ? { status: 422, body: { ok: false, error: { message: 'Message rejected by host' } } }
    : { status: 200, body: { ok: true, data: { runId: 'accepted-run', status: 'queued' } } })
  await openForm(page, 'definitions')
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: /Run$/ }).click()
  await expect(dialog.getByRole('alert')).toContainText('Message rejected by host')
  await expect(dialog.getByLabel('message')).toHaveValue('hello')
  await dialog.getByLabel('message').fill('corrected')
  await dialog.getByRole('button', { name: /Run$/ }).click()
  await expect(page).toHaveURL(/\/p\/workflows\/runs\/accepted-run$/)
  expect(attempts()).toBe(2)
})
