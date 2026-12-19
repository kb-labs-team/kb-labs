import { test, expect } from '@playwright/test'
import { dirname, join } from 'node:path'
import { projectServicePath } from '@kb-labs/plugin-contracts/project-service-path'
import { errorCatalog } from '@kb-labs/core-platform/error-envelope'
import { connectToInstalledStudio, openInstalledStudio } from '../../installed-studio'
import { restartPlatform } from '../../../kb-command'

const GATEWAY = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '')
const analyticsStatsUnsupported = errorCatalog.codes.find(({ code }) => code === 'KB_ANALYTICS_STATS_UNSUPPORTED')
const studioAccessMode = process.env.KB_ACCESS_MODE ?? 'local'

async function signInIfSecured(page: import('@playwright/test').Page) {
  if (studioAccessMode !== 'secured') return
  const email = process.env.KB_STUDIO_ADMIN_EMAIL
  const password = process.env.KB_STUDIO_ADMIN_PASSWORD
  expect(email, 'KB_STUDIO_ADMIN_EMAIL is required in secured mode').toBeTruthy()
  expect(password, 'KB_STUDIO_ADMIN_PASSWORD is required in secured mode').toBeTruthy()
  await page.goto(`${GATEWAY}/`)
  await expect(page).toHaveURL(/\/login$/)
  await page.getByLabel('Email').fill(email!)
  await page.getByLabel('Password').fill(password!)
  await page.getByRole('button', { name: /sign in|log in/i }).click()
  await expect(page).not.toHaveURL(/\/login$/)
}

test('Analytics stats unsupported shows catalog guidance @S-121.8', async ({ page }) => {
  test.skip(process.env.KB_STUDIO_FRESH_HOST_JOURNEY !== '1', 'Enabled by the fresh-host journey hook')
  await signInIfSecured(page)
  const projectId = process.env.KB_STUDIO_PROJECT_ID!
  expect(projectId).toBeTruthy()
  expect(analyticsStatsUnsupported).toBeDefined()
  const { httpStatus, processExitClass, ...error } = analyticsStatsUnsupported!
  void processExitClass
  await page.addInitScript(id => localStorage.setItem('kb-studio-active-project', id), projectId)
  await page.route(`**${projectServicePath(projectId, 'rest', 'plugins/analytics/overview')}*`, async route => {
    await route.fulfill({ status: httpStatus, contentType: 'application/json', body: JSON.stringify({ ok: false, error }) })
  })
  await page.goto(`${GATEWAY}/p/analytics/overview`)
  await expect(page.getByText(error.code, { exact: false })).toBeVisible()
  await expect(page.getByText(error.hint, { exact: false })).toBeVisible()
  await expect(page.getByText('Total Events', { exact: true })).toHaveCount(0)
})

test('Project Analytics overview and retired routes @S-121.1 @S-121.7', async ({ page }) => {
  test.skip(!process.env.KB_ANALYTICS_PLUGIN_PROJECT, 'Requires a project with Analytics enabled')
  await signInIfSecured(page)
  await page.addInitScript(id => localStorage.setItem('kb-studio-active-project', id), process.env.KB_ANALYTICS_PLUGIN_PROJECT!)
  await page.goto(`${GATEWAY}/p/analytics/overview`)
  await expect(page.getByRole('heading', { name: 'Analytics Overview', exact: true })).toBeVisible()
  for (const label of ['Total Events', 'Event Types', 'Sources', 'Actors', 'LLM Usage', 'Embeddings']) {
    await expect(page.getByText(label, { exact: true }).first()).toBeVisible()
  }
  for (const path of ['/analytics/overview', '/analytics/cache', '/analytics/storage', '/analytics/vectorstore']) {
    await page.goto(`${GATEWAY}${path}`)
    await expect(page.getByText('Page not found', { exact: true })).toBeVisible()
  }
})

test('Analytics event filters and details @S-121.2 @S-121.5', async ({ page }) => {
  test.skip(!hasFixtures('KB_STUDIO_ANALYTICS_EVENT_TYPE', 'KB_STUDIO_ANALYTICS_SOURCE',
    'KB_STUDIO_ANALYTICS_EVENT_ID', 'KB_ANALYTICS_PLUGIN_PROJECT'), 'Requires seeded project analytics')
  await signInIfSecured(page)
  const type = requireFixture('KB_STUDIO_ANALYTICS_EVENT_TYPE')
  const source = requireFixture('KB_STUDIO_ANALYTICS_SOURCE')
  await page.addInitScript(id => localStorage.setItem('kb-studio-active-project', id), requireFixture('KB_ANALYTICS_PLUGIN_PROJECT'))
  await page.goto(`${GATEWAY}/p/analytics/events`)
  await expect(page.getByRole('heading', { name: 'Event Log' })).toBeVisible()
  await page.getByRole('combobox', { name: 'Event type' }).click()
  await page.getByRole('option', { name: type, exact: true }).click()
  await page.getByRole('combobox', { name: 'Source' }).click()
  await page.getByRole('option', { name: source, exact: true }).click()
  const rows = page.getByRole('table', { name: 'Events' }).getByRole('row').filter({ has: page.getByRole('cell') })
  await expect(rows.first()).toContainText(type)
  await expect(rows.first()).toContainText(source)
  for (const row of await rows.all()) {
    await expect(row).toContainText(type)
    await expect(row).toContainText(source)
  }
  const listResponse = page.waitForResponse(r => r.url().includes('/plugins/analytics/events?')
    && !new URL(r.url()).searchParams.has('detailId'))
  await page.getByRole('button', { name: 'Refresh' }).click()
  const list = (await (await listResponse).json()).data
  const detailResponse = page.waitForResponse(r => new URL(r.url()).searchParams.has('detailId'))
  await rows.first().getByRole('button', { name: type }).click()
  const detail = await detailResponse
  const query = new URL(detail.url()).searchParams
  const selected = list.events.find((event: { id: string }) => event.id === query.get('detailId')) as
    { id: string; ts: string; type: string; source: { product: string } } | undefined
  expect(selected).toBeDefined()
  expect(query.get('from')).toBe(selected!.ts)
  expect(query.get('to')).toBe(selected!.ts)
  expect(query.get('type')).toBe(selected!.type)
  expect(query.get('source')).toBe(selected!.source.product)
  expect(query.get('limit')).toBe('100')
  expect(query.get('offset')).toBe('0')
  await expect(page.getByText('Payload', { exact: true })).toBeVisible()
  await expect(page.getByRole('dialog')).toContainText(source)
})

test('Analytics usage period and model filters update the trend @S-121.3 @S-121.4', async ({ page }) => {
  test.skip(!process.env.KB_ANALYTICS_PLUGIN_PROJECT, 'Requires seeded project analytics')
  await signInIfSecured(page)
  await page.addInitScript(id => localStorage.setItem('kb-studio-active-project', id), process.env.KB_ANALYTICS_PLUGIN_PROJECT!)
  await page.goto(`${GATEWAY}/p/analytics/llm`)
  await expect(page.getByRole('heading', { name: 'AI spend' })).toBeVisible()
  await page.getByText('Last 30 days', { exact: true }).click()
  const period = page.waitForResponse(r => r.url().includes('/plugins/analytics/report?') && new URL(r.url()).searchParams.get('days') === '7')
  await page.getByText('Last 7 days', { exact: true }).click()
  const data = (await (await period).json()).data
  expect(data.models.length).toBeGreaterThan(0)
  const model = data.models.find((row: { current: { calls: number } }) => row.current.calls > 0).model
  await page.getByRole('combobox', { name: 'Model' }).press('ArrowDown')
  const filtered = page.waitForResponse(r => new URL(r.url()).searchParams.get('model') === model)
  await page.getByText(model, { exact: true }).last().click()
  expect((await (await filtered).json()).data.models).toHaveLength(1)
  await expect(page.getByText('Daily Usage Trend', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Clear model filter' }).click()
})

test('Project Analytics signals volatile persistence @S-275.1', async ({ page }) => {
  test.skip(!process.env.KB_ANALYTICS_PLUGIN_PROJECT, 'Requires an Analytics project')
  await signInIfSecured(page)
  const id = process.env.KB_ANALYTICS_PLUGIN_PROJECT!
  await page.addInitScript(project => localStorage.setItem('kb-studio-active-project', project), id)
  await page.route(`**${projectServicePath(id, 'rest', 'plugins/analytics/overview')}*`, async route => {
    const response = await route.fetch()
    const body = await response.json() as { data: { stats: { persistence: unknown } } }
    const notice = errorCatalog.codes.find(({ code }) => code === 'KB_ANALYTICS_PERSISTENCE_VOLATILE')!
    body.data.stats.persistence = { kind: 'ephemeral', notice: { message: notice.message, hint: notice.hint } }
    await route.fulfill({ response, json: body })
  })
  await page.goto(`${GATEWAY}/p/analytics/overview`)
  await expect(page.getByText('Total Events', { exact: true })).toBeVisible()
  await expect(page.getByText(/in memory/i)).toBeVisible()
})

test('Installed analytics preserves recorded activity across restart @S-347.1 @S-347.2', async ({ page }) => {
  test.skip(!hasFixtures('KB_STUDIO_ANALYTICS_EVENT_TYPE', 'KB_STUDIO_ANALYTICS_SOURCE',
    'KB_STUDIO_ANALYTICS_EVENT_ID', 'KB_STUDIO_PROJECT_ID'), 'Requires installed analytics fixtures')
  test.setTimeout(360_000)
  const projectId = requireFixture('KB_STUDIO_PROJECT_ID')
  const eventType = requireFixture('KB_STUDIO_ANALYTICS_EVENT_TYPE')
  const source = requireFixture('KB_STUDIO_ANALYTICS_SOURCE')
  const eventId = requireFixture('KB_STUDIO_ANALYTICS_EVENT_ID')
  await page.addInitScript(id => localStorage.setItem('kb-studio-active-project', id), projectId)
  await connectToInstalledStudio(page.request)
  const eventsUrl = `${GATEWAY}${projectServicePath(projectId, 'rest', 'plugins/analytics/events')}?type=${encodeURIComponent(eventType)}&source=${encodeURIComponent(source)}`
  const verifyEvent = async () => {
    const response = await page.request.get(eventsUrl)
    expect(response.ok()).toBe(true)
    const body = await response.json() as { data: { events: Array<{ id: string }> } }
    expect(body.data.events.some(event => event.id === eventId)).toBe(true)
  }
  await verifyEvent()
  const before = page.waitForResponse(r => r.url().includes('/plugins/analytics/overview'))
  await page.goto(`${GATEWAY}/p/analytics/overview`)
  const initial = (await (await before).json()).data
  expect(initial.stats.totalEvents).toBeGreaterThan(0)
  await expect(page.getByText('Total Events', { exact: true })).toBeVisible()
  if (!initial.llm.calls) await expect(page.getByText('No model usage recorded', { exact: true }).first()).toBeVisible()
  const kb = requireFixture('KB_STUDIO_KB_BIN')
  const root = process.env.KB_PLATFORM_ROOT || process.env.KB_JOURNEY_PLATFORM_ROOT || requireFixture('KB_PLATFORM_ROOT')
  restartPlatform(join(dirname(kb), 'kb-create'), root)
  await verifyEvent()
  const after = page.waitForResponse(r => r.url().includes('/plugins/analytics/overview'))
  await page.reload()
  const restored = (await (await after).json()).data
  expect(restored.stats.totalEvents).toBeGreaterThanOrEqual(initial.stats.totalEvents)
  await expect(page.getByRole('heading', { name: 'Analytics Overview' })).toBeVisible()
})

if (hasFixtures('KB_STUDIO_DIAGNOSTIC_PROJECT', 'KB_STUDIO_DIAGNOSTIC_RUN_ID',
  'KB_STUDIO_HEALTHY_PROJECT_RUN_ID')) {
test('Failed workflow is scoped to its registered project @S-122.1', async ({ page }) => {
  const projectName = requireFixture('KB_STUDIO_DIAGNOSTIC_PROJECT')
  const runId = requireFixture('KB_STUDIO_DIAGNOSTIC_RUN_ID')
  const healthyRunId = requireFixture('KB_STUDIO_HEALTHY_PROJECT_RUN_ID')
  const projectId = process.env.KB_STUDIO_PROJECT_ID
  const projectBId = process.env.KB_STUDIO_PROJECT_B_ID
  expect(projectId, 'KB_STUDIO_PROJECT_ID must identify Project A').toBeTruthy()
  expect(projectBId, 'KB_STUDIO_PROJECT_B_ID must identify Project B').toBeTruthy()

  await page.addInitScript(id => localStorage.setItem('kb-studio-active-project', id), projectId!)
  await page.goto(`${GATEWAY}/`)
  if (studioAccessMode === 'secured') {
    await expect(page).toHaveURL(/\/login$/)
    await page.getByLabel('Email').fill(process.env.KB_STUDIO_ADMIN_EMAIL!)
    await page.getByLabel('Password').fill(process.env.KB_STUDIO_ADMIN_PASSWORD!)
    await page.getByRole('button', { name: /sign in|log in/i }).click()
    await expect(page).not.toHaveURL(/\/login$/)
  }
  const projectRunsResponse = page.waitForResponse(response => {
    const url = new URL(response.url())
    return response.request().method() === 'GET'
      && url.pathname === projectServicePath(projectId!, 'workflow', 'runs')
  })
  await page.goto(`${GATEWAY}/p/workflows/runs`)
  await expect(page.getByRole('button', { name: `Active project: ${projectName}` })).toBeVisible()
  const response = await projectRunsResponse
  expect(response.ok(), 'Project A workflow runs request must succeed').toBe(true)
  const payload = await response.json() as {
    data?: { runs?: Array<Record<string, unknown>> }
  }
  const runs = payload.data?.runs
  expect(Array.isArray(runs), 'Project A response must contain its runs').toBe(true)
  const failedRun = runs!.find(run => run.id === runId)
  expect(failedRun, 'Project A response must contain the exact failed run').toBeDefined()
  expect(failedRun!.status).toBe('failed')
  expect(failedRun!.name).toBe('journey-fails')
  expect(failedRun!.version).toBe('1.0.0')
  expect(failedRun!.finishedAt).toEqual(expect.any(String))
  expect(Number.isFinite(Date.parse(failedRun!.finishedAt as string))).toBe(true)
  expect(runs!.some(run => run.id === healthyRunId)).toBe(false)

  await page.getByText('Table', { exact: true }).click()
  await expect(page.getByRole('radio', { name: 'Table', exact: true })).toBeChecked()
  await expect(page.getByRole('columnheader', { name: 'Finished At', exact: true })).toBeVisible()
  const runRow = page.locator(`tr[data-row-key=${JSON.stringify(runId)}]`)
  await expect(runRow).toHaveCount(1)
  await expect(runRow).toBeVisible()
  await expect(runRow).toContainText(runId.slice(0, 16))
  await expect(runRow).toContainText(`${String(failedRun!.name)}@${String(failedRun!.version)}`)
  await expect(runRow).toContainText('FAILED')
  const finishedAt = runRow.locator('time')
  await expect(finishedAt).toBeVisible()
  await expect(finishedAt).toHaveAttribute('dateTime', failedRun!.finishedAt as string)
  const browserFinishedAt = await page.evaluate(
    value => new Date(value).toLocaleString(), failedRun!.finishedAt as string)
  await expect(finishedAt).toHaveText(browserFinishedAt)
  await expect(page.locator(`tr[data-row-key=${JSON.stringify(healthyRunId)}]`)).toHaveCount(0)
})
}

if (hasFixtures('KB_STUDIO_DIAGNOSTIC_PROJECT', 'KB_STUDIO_UNHEALTHY_RUNTIME', 'KB_STUDIO_RUNTIME_ERROR')) {
test('Observability names the unhealthy runtime @S-122.4', async ({ page }) => {
  const projectName = requireFixture('KB_STUDIO_DIAGNOSTIC_PROJECT')
  const unhealthyRuntime = requireFixture('KB_STUDIO_UNHEALTHY_RUNTIME')
  const healthError = requireFixture('KB_STUDIO_RUNTIME_ERROR')
  await signInIfSecured(page)
  await page.goto(`${GATEWAY}/observability/metrics`)
  await expect(page.getByText(unhealthyRuntime, { exact: true })).toBeVisible()
  await expect(page.getByText(/unhealthy|degraded/i)).toBeVisible()
  await expect(page.getByText(healthError, { exact: false })).toBeVisible()
  await expect(page.getByText(projectName, { exact: true })).toBeVisible()
})
}

if (hasFixtures('KB_STUDIO_ADMIN_TOKEN', 'KB_STUDIO_MEMBER_TOKEN')) {
test('Supported platform settings persist and validate @S-183.1 @S-183.2 @S-183.3 @S-183.4 @S-183.5', async ({ page, request }) => {
  const adminToken = requireFixture('KB_STUDIO_ADMIN_TOKEN')
  const memberToken = requireFixture('KB_STUDIO_MEMBER_TOKEN')
  await signInIfSecured(page)
  await page.goto(`${GATEWAY}/settings`)
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible()
  await expect(page.getByLabel('platform.execution.mode')).toBeVisible()
  await expect(page.getByLabel('platform.core.workflows.maxConcurrent')).toBeVisible()
  await expect(page.getByLabel(/adapter bindings/i)).toHaveCount(0)
  await page.getByLabel('platform.execution.mode').selectOption('worker-pool')
  await page.getByRole('button', { name: 'Save settings' }).click()
  await page.reload()
  await expect(page.getByLabel('platform.execution.mode')).toHaveValue('worker-pool')
  await page.getByLabel('platform.core.workflows.maxConcurrent').fill('4')
  await page.getByRole('button', { name: 'Save settings' }).click()
  await page.reload()
  await expect(page.getByLabel('platform.core.workflows.maxConcurrent')).toHaveValue('4')
  await page.getByLabel('platform.execution.mode').fill('turbo')
  await page.getByRole('button', { name: 'Save settings' }).click()
  await expect(page.getByText(/platform\.execution\.mode/i)).toBeVisible()
  await expect(page.getByLabel('platform.execution.mode')).toHaveValue('worker-pool')

  const mutation = await request.put(`${GATEWAY}/api/v1/settings/platform.execution.mode`, {
    headers: { Authorization: `Bearer ${memberToken}` }, data: { value: 'inline' },
  })
  expect([401, 403]).toContain(mutation.status())
  expect(adminToken).toBeTruthy()
})
}

if (hasFixtures('KB_STUDIO_PROJECT_A_NAME', 'KB_STUDIO_PROJECT_B_NAME',
  'KB_STUDIO_PROJECT_A_EVENT', 'KB_STUDIO_PROJECT_B_EVENT')) {
test('Project analytics and dashboard remain isolated @S-201.1 @S-201.2 @S-201.4', async ({ page }) => {
  const aName = requireFixture('KB_STUDIO_PROJECT_A_NAME')
  const bName = requireFixture('KB_STUDIO_PROJECT_B_NAME')
  const aMarker = requireFixture('KB_STUDIO_PROJECT_A_EVENT')
  const bMarker = requireFixture('KB_STUDIO_PROJECT_B_EVENT')
  const source = process.env.KB_STUDIO_ANALYTICS_SOURCE || '@kb-labs/e2e-analytics-emitter'
  const selectProject = async (name: string) => {
    await page.getByRole('button', { name: /Active project:/ }).click()
    await page.getByRole('menuitem', { name, exact: true }).click()
    await expect(page.getByRole('button', { name: `Active project: ${name}` })).toBeVisible()
  }
  const verifyProject = async (name: string, marker: string, other: string) => {
    await selectProject(name)
    await page.goto(`${GATEWAY}/p/analytics/overview`)
    await expect(page.getByRole('button', { name: `Active project: ${name}` })).toBeVisible()
    await expect(page.getByText('Total Events', { exact: true })).toBeVisible()
    await page.goto(`${GATEWAY}/p/analytics/events`)
    await page.getByRole('combobox', { name: 'Event type' }).click()
    await page.getByRole('option', { name: 'case.analytics.persist', exact: true }).click()
    await page.getByRole('combobox', { name: 'Source' }).click()
    await page.getByRole('option', { name: source, exact: true }).click()
    await page.getByRole('button', { name: 'case.analytics.persist', exact: true }).first().click()
    await expect(page.getByRole('dialog')).toContainText(marker)
    await expect(page.getByRole('dialog')).not.toContainText(other)
    await page.goto(`${GATEWAY}/`)
    await expect(page.getByRole('button', { name: `Active project: ${name}` })).toBeVisible()
  }

  await signInIfSecured(page)
  await page.goto(`${GATEWAY}/`)
  await verifyProject(aName, aMarker, bMarker)
  await verifyProject(bName, bMarker, aMarker)
  await verifyProject(aName, aMarker, bMarker)
})
}

test('Logs project deep link yields to manual project selection @S-201.5', async ({ page }) => {
  const projectA = { id: 'logs-project-a', name: 'Logs Project A' }
  const projectB = { id: 'logs-project-b', name: 'Logs Project B' }
  const requestedProjects: string[] = []
  const streamedProjects: string[] = []
  const logsFor = (id: string, marker: string) => ({
    ok: true,
    data: {
      logs: [{ id: `${id}-log`, time: new Date().toISOString(), level: 'info', msg: marker }],
      total: 1,
      filters: {},
      bufferStats: { size: 1, maxSize: 100 },
    },
  })

  await page.addInitScript(id => localStorage.setItem('kb-studio-active-project', id), projectA.id)
  await page.route('**/api/v1/projects', route => route.fulfill({ json: [projectA, projectB].map(project => ({
    ...project,
    status: 'active',
    declaration: 'present',
    pathExists: true,
    addedAt: new Date().toISOString(),
    lastUsedAt: null,
    path: `/tmp/${project.id}`,
    stateDir: `/tmp/${project.id}/.kb`,
    runtime: { state: 'ready', restarts: 0 },
  })) }))
  for (const [project, marker] of [[projectA, 'a-only-log'], [projectB, 'b-only-log']] as const) {
    await page.route(`**/api/v1/projects/${project.id}/rest/logs**`, async route => {
      requestedProjects.push(project.id)
      await route.fulfill({ json: logsFor(project.id, marker) })
    })
    await page.route(`**/api/v1/projects/${project.id}/rest/logs/stream**`, route => {
      streamedProjects.push(project.id)
      return route.fulfill({ status: 200, headers: { 'content-type': 'text/event-stream' }, body: '' })
    })
  }

  await connectToInstalledStudio(page.request)
  await page.goto(`${GATEWAY}/observability/logs?projectId=${projectA.id}&mode=history`)
  await expect(page.getByRole('button', { name: `Active project: ${projectA.name}` })).toBeVisible()
  await expect(page.getByText('a-only-log', { exact: true })).toBeVisible()

  await page.getByRole('button', { name: `Active project: ${projectA.name}` }).click()
  await page.getByRole('menuitem', { name: projectB.name, exact: true }).click()
  await expect(page.getByRole('button', { name: `Active project: ${projectB.name}` })).toBeVisible()
  await expect(page.getByText('b-only-log', { exact: true })).toBeVisible()
  await expect(page.getByText('a-only-log', { exact: true })).toHaveCount(0)
  await expect.poll(() => requestedProjects.at(-1)).toBe(projectB.id)
  await expect.poll(() => streamedProjects.at(-1)).toBe(projectB.id)
})

if (hasFixtures('KB_STUDIO_PROJECT_A_NAME', 'KB_STUDIO_PROJECT_B_NAME')) {
test('Project selector stays in the sidebar and switching clears stale analytics @S-196.6', async ({ page }) => {
  const aName = requireFixture('KB_STUDIO_PROJECT_A_NAME')
  const bName = requireFixture('KB_STUDIO_PROJECT_B_NAME')
  await openInstalledStudio(page, '/p/analytics/overview')

  const selector = page.getByRole('button', { name: /active project/i })
  await expect(selector).toBeVisible()
  const search = page.getByRole('button', { name: /search/i })
  await expect(search).toBeVisible()
  expect((await selector.boundingBox())!.y).toBeLessThan((await search.boundingBox())!.y)

  await selector.click()
  await page.getByRole('menuitem', { name: bName, exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Analytics Overview', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: new RegExp(bName) })).toBeVisible()

  await page.getByRole('button', { name: 'Collapse sidebar' }).click()
  const compactSelector = page.getByRole('button', { name: /active project/i })
  await expect(compactSelector).toBeVisible()
  await compactSelector.click()
  await page.getByRole('menuitem', { name: aName, exact: true }).click()
  await expect(page.getByRole('button', { name: new RegExp(aName) })).toBeVisible()
})
}

test('Analytics plugin shows measured coverage and filters the whole report @S-121.9', async ({ page }) => {
  test.skip(!process.env.KB_ANALYTICS_PLUGIN_PROJECT, 'Requires the project with seeded analytics plugin usage')
  await signInIfSecured(page)
  const id = process.env.KB_ANALYTICS_PLUGIN_PROJECT!
  await page.addInitScript(project => localStorage.setItem('kb-studio-active-project', project), id)
  const report = page.waitForResponse(response => response.url().includes('/plugins/analytics/report?'))
  await page.goto(`${GATEWAY}/p/analytics/llm`)
  const response = await report
  expect(response.ok()).toBeTruthy()
  const { data } = await response.json()
  expect(data.current.calls).toBeGreaterThan(data.current.priced)
  await expect(page.getByText('Usage summary', { exact: true })).toBeVisible()
  await expect(page.getByText('No comparable period', { exact: true })).toHaveCount(0)
  await expect(page.getByText(`${data.current.priced} of ${data.current.calls} calls priced`, { exact: true })).toBeVisible()
  await expect(page.getByText('Today is still in progress', { exact: false })).toBeVisible()
  await expect(page.getByRole('table', { name: 'Spend by model' })).toBeVisible()
  const model = data.models.find((row: { current: { calls: number } }) => row.current.calls > 0).model
  const filtered = page.waitForResponse(r => new URL(r.url()).searchParams.get('model') === model)
  await page.getByRole('button', { name: model, exact: true }).click()
  const result = (await (await filtered).json()).data
  expect(result.models).toHaveLength(1)
  await expect(page.getByRole('figure')).toContainText(result.current.priced ? 'Daily spend' : 'Daily calls')
  await expect(page.getByRole('figure').locator('canvas, svg').first()).toBeVisible()
  await expect(page.getByText(`${result.current.priced} of ${result.current.calls} calls priced`, { exact: true })).toBeVisible()
})

test('AI spend stays readable when automatic appearance changes live @S-121.12', async ({ page }) => {
  test.skip(!process.env.KB_ANALYTICS_PLUGIN_PROJECT, 'Requires the project with seeded analytics plugin usage')
  await signInIfSecured(page)
  const id = process.env.KB_ANALYTICS_PLUGIN_PROJECT!
  await page.addInitScript(project => {
    localStorage.setItem('kb-studio-active-project', project)
    localStorage.setItem('studio-ui-theme', 'auto')
  }, id)
  await page.emulateMedia({ colorScheme: 'light' })
  const report = page.waitForResponse(response => response.url().includes('/plugins/analytics/report?'))
  await page.goto(`${GATEWAY}/p/analytics/llm`)
  const response = await report
  expect(response.ok()).toBeTruthy()
  const { data } = await response.json()
  expect(data.current.calls).toBeGreaterThan(0)
  const html = page.locator('html')
  await expect(html).toHaveAttribute('data-theme', 'light')
  await expect(page.getByText('Usage summary', { exact: true })).toBeVisible()
  await expect(page.getByText('Spend by model', { exact: true })).toBeVisible()
  const table = page.getByRole('table', { name: 'Spend by model' })
  const chart = page.getByRole('figure').locator('canvas').first()
  await expect(table).toBeVisible()
  await expect(chart).toBeVisible()
  const tableText = await table.innerText()
  await html.evaluate(element => element.setAttribute('data-test-session', 'unchanged'))

  const tooltip = page.locator('.g2-tooltip:visible')
  const dayIndex = data.daily.findIndex((day: { calls: number; priced: number }) =>
    data.current.priced ? day.priced > 0 : day.calls > 0)
  expect(dayIndex).toBeGreaterThanOrEqual(0)
  async function showTooltip() {
    let result: { text: string; background: string } | undefined
    await expect(async () => {
      await chart.scrollIntoViewIfNeeded()
      const box = await chart.boundingBox()
      expect(box).toBeTruthy()
      const x = box!.x + box!.width * (0.1 + 0.86 * (dayIndex + 0.5) / data.daily.length)
      const y = box!.y + box!.height * 0.45
      await page.mouse.move(0, 0)
      await page.mouse.move(x, y)
      await expect(tooltip).toBeVisible({ timeout: 800 })
      await expect(tooltip).toHaveText(/\S/, { timeout: 800 })
      result = {
        text: await tooltip.innerText(),
        background: await tooltip.evaluate(element => getComputedStyle(element).backgroundColor),
      }
    }).toPass({ timeout: 10_000, intervals: [100, 300, 600] })
    return result!
  }
  const lightTooltip = await showTooltip()
  await page.mouse.move(0, 0)
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect(html).toHaveAttribute('data-theme', 'dark')
  await expect(html).toHaveAttribute('data-test-session', 'unchanged')
  await expect(page.getByText('Usage summary', { exact: true })).toBeVisible()
  await expect(table).toBeVisible()
  await expect.poll(() => table.innerText()).toBe(tableText)
  await expect(page.getByText(`${data.current.priced} of ${data.current.calls} calls priced`, { exact: true })).toBeVisible()
  const darkTooltip = await showTooltip()
  expect(darkTooltip.text).toBe(lightTooltip.text)
  expect(darkTooltip.background).not.toBe(lightTooltip.background)
})

function hasFixtures(...names: string[]): boolean {
  return names.every(name => Boolean(process.env[name]))
}

function requireFixture(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Analytics Studio journey requires ${name}`)
  return value
}

test('Event filters and detail handle long values @S-121.16', async ({ page }) => {
  test.skip(!process.env.KB_ANALYTICS_PLUGIN_PROJECT, 'Requires an Analytics project')
  await signInIfSecured(page)
  const project = process.env.KB_ANALYTICS_PLUGIN_PROJECT!
  const type = 'llm.completion.completed.with.a.long.event.type.for.layout'
  const source = '@kb-labs/a-very-long-project-source-name-for-layout-verification'
  const agent = 'Mozilla/5.0 ' + 'LongUserAgentToken'.repeat(90)
  const ts = '2026-12-15T12:00:00.000Z'
  const event = { id: 'long-event', schema: 'kb.v1', type, ts, ingestTs: ts,
    source: { product: source, version: '1.0.0' }, runId: 'run-' + 'x'.repeat(160),
    actor: { type: 'user', name: 'actor-' + 'y'.repeat(160) }, payload: { userAgent: agent } }
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.addInitScript(id => localStorage.setItem('kb-studio-active-project', id), project)
  await page.route('**/plugins/analytics/overview*', async route => {
    const response = await route.fetch()
    const body = await response.json()
    body.data.stats.byType = { [type]: 1 }
    body.data.stats.bySource = { [source]: 1 }
    await route.fulfill({ response, json: body })
  })
  await page.route('**/plugins/analytics/events*', async route => {
    const query = new URL(route.request().url()).searchParams
    const { payload: _payload, ...summary } = event
    await route.fulfill({ json: { ok: true, data: {
      events: [query.has('detailId') ? event : summary], total: 1, hasMore: false,
    } } })
  })
  await page.goto(`${GATEWAY}/p/analytics/events`)
  await page.getByRole('combobox', { name: 'Event type' }).press('ArrowDown')
  await page.getByRole('option', { name: type, exact: true }).click()
  await page.getByRole('combobox', { name: 'Source' }).press('ArrowDown')
  await page.getByRole('option', { name: source, exact: true }).click()
  for (const [label, expected] of [['Event type', type], ['Source', source]]) {
    const select = page.locator('.ant-select').filter({ has: page.getByRole('combobox', { name: label }) })
    const value = select.locator('.ant-select-selection-item')
    await expect(value).toContainText(expected)
    await expect.poll(() => value.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  }
  const from = await page.getByLabel('From date').boundingBox()
  const to = await page.getByLabel('To date').boundingBox()
  expect(from && to && Math.abs(from.y - to.y) < 4).toBeTruthy()
  await expect(page.getByRole('button', { name: 'Clear filters' })).toBeVisible()
  await page.getByRole('table', { name: 'Events' }).getByRole('button', { name: type }).click()
  const drawer = page.getByRole('dialog')
  await expect(drawer).toContainText('userAgent')
  await expect(drawer).toContainText(event.runId)
  const body = drawer.locator('.ant-drawer-body')
  await expect.poll(() => body.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await page.setViewportSize({ width: 800, height: 900 })
  await expect.poll(() => body.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  for (const [label, expected] of [['Event type', type], ['Source', source]]) {
    const select = page.locator('.ant-select').filter({ has: page.getByRole('combobox', { name: label }) })
    const value = select.locator('.ant-select-selection-item')
    await expect(value).toContainText(expected)
    await expect.poll(() => value.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  }
  const typeBox = await page.getByRole('combobox', { name: 'Event type' }).boundingBox()
  const sourceBox = await page.getByRole('combobox', { name: 'Source' }).boundingBox()
  expect(typeBox && sourceBox && sourceBox.y > typeBox.y).toBeTruthy()
})
