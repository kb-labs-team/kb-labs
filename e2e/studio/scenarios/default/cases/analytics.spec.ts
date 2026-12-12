import { test, expect } from '@playwright/test'
import { dirname, join } from 'node:path'
import { projectServicePath } from '@kb-labs/plugin-contracts/project-service-path'
import { errorCatalog } from '@kb-labs/core-platform/error-envelope'
import { connectToInstalledStudio, openInstalledStudio } from '../../installed-studio'
import { runProcessSync } from '../../../kb-command'

const GATEWAY = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '')
const analyticsStatsUnsupported = errorCatalog.codes.find(({ code }) => code === 'KB_ANALYTICS_STATS_UNSUPPORTED')
const studioAccessMode = process.env.KB_ACCESS_MODE ?? 'local'

test('Analytics stats unsupported shows catalog guidance @S-121.8', async ({ page }) => {
  test.skip(process.env.KB_STUDIO_FRESH_HOST_JOURNEY !== '1', 'Enabled by the fresh-host journey hook')
  const projectId = process.env.KB_STUDIO_PROJECT_ID
  expect(projectId, 'KB_STUDIO_PROJECT_ID must identify the project registered by the fresh-host journey').toBeTruthy()
  expect(analyticsStatsUnsupported, 'KB_ANALYTICS_STATS_UNSUPPORTED must exist in the platform error catalog').toBeDefined()
  const { httpStatus, processExitClass, ...error } = analyticsStatsUnsupported!
  void processExitClass
  await page.addInitScript(id => localStorage.setItem('kb-studio-active-project', id), projectId!)
  await page.route(`**${projectServicePath(projectId!, 'rest', 'analytics/stats')}`, async route => {
    await route.fulfill({
      status: httpStatus,
      contentType: 'application/json',
      body: JSON.stringify({ ok: false, error }),
    })
  })

  await page.goto(`${GATEWAY}/analytics/overview`)
  await expect(page.getByText('Analytics Not Configured', { exact: true })).toBeVisible()
  await expect(page.getByText(error.hint, { exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Analytics Overview', exact: true })).toHaveCount(0)
  await expect(page.getByText('Total Events', { exact: true })).toHaveCount(0)
})

test('Analytics overview excludes raw adapter telemetry and retired pages stay absent @S-121.1 @S-121.7', async ({ page }) => {
  await openInstalledStudio(page, '/analytics/overview')
  await expect(page.getByRole('heading', { name: 'Analytics Overview', exact: true })).toBeVisible()
  await expect(page.getByText('LLM Usage', { exact: true }).first()).toBeVisible()
  await expect(page.getByText('Embeddings', { exact: true }).first()).toBeVisible()
  for (const label of ['Cache Usage', 'Storage Usage', 'VectorStore Usage']) {
    await expect(page.getByText(label, { exact: true })).toHaveCount(0)
  }

  for (const path of ['/analytics/cache', '/analytics/storage', '/analytics/vectorstore']) {
    await page.goto(`${GATEWAY}${path}`)
    await expect(page).toHaveURL(`${GATEWAY}${path}`)
    await expect(page.getByText('Page not found', { exact: true })).toBeVisible()
    await expect(page.getByRole('heading', { name: /Cache Usage|Storage Usage|VectorStore Usage/ })).toHaveCount(0)
  }
})

if (hasFixtures('KB_STUDIO_ANALYTICS_EVENT_TYPE', 'KB_STUDIO_ANALYTICS_SOURCE',
  'KB_STUDIO_ANALYTICS_EVENT_ID', 'KB_STUDIO_PROJECT_ID')) {
test('Installed analytics overview shows persisted activity and distinguishes absent model usage @S-347.1 @S-347.2', async ({ page }) => {
  test.setTimeout(360_000)
  const projectId = requireFixture('KB_STUDIO_PROJECT_ID')
  const eventType = requireFixture('KB_STUDIO_ANALYTICS_EVENT_TYPE')
  const source = requireFixture('KB_STUDIO_ANALYTICS_SOURCE')
  const eventId = requireFixture('KB_STUDIO_ANALYTICS_EVENT_ID')
  await page.addInitScript(id => localStorage.setItem('kb-studio-active-project', id), projectId)
  await connectToInstalledStudio(page.request)

  const persisted = await page.request.get(`${GATEWAY}${projectServicePath(
    projectId, 'rest', `analytics/events?type=${encodeURIComponent(eventType)}&source=${encodeURIComponent(source)}`,
  )}`)
  expect(persisted.ok(), 'The installed REST API must expose the analytics fixture after restart').toBe(true)
  const eventPayload = await persisted.json() as { data?: { events?: Array<{ id?: string }> } }
  expect(eventPayload.data?.events?.some(event => event.id === eventId),
    'The real emitter event must still be stored after the platform restart').toBe(true)

  const statsResponse = page.waitForResponse(response => response.url().includes('/analytics/stats'))
  const llmResponse = page.waitForResponse(response => response.url().includes('/adapters/llm/usage'))
  await page.goto(`${GATEWAY}/analytics/overview`)
  await expect(page.getByRole('heading', { name: 'Analytics Overview', exact: true })).toBeVisible()
  await expect(page.getByText('Total Events', { exact: true })).toBeVisible()
  const totalEventsMetric = page.getByText('Total Events', { exact: true }).locator('..')
  await expect(totalEventsMetric).toHaveCount(1)
  const stats = await (await statsResponse).json() as { data?: { totalEvents?: number } }
  expect(stats.data?.totalEvents, 'The overview stats must include the recorded fixture event').toBeGreaterThan(0)
  await expect(totalEventsMetric.getByText(String(stats.data?.totalEvents), { exact: true })).toBeVisible()

  const llm = await (await llmResponse).json() as { data?: { totalRequests?: number } }
  const verifyUsage = async (requests: number | undefined) => {
    if ((requests ?? 0) === 0) {
      await expect(page.getByRole('status').getByText('No model usage recorded', { exact: true })).toBeVisible()
    } else {
      await expect(page.getByText('LLM Usage', { exact: true }).first()).toBeVisible()
      await expect(page.getByText(String(requests), { exact: true })).toBeVisible()
    }
  }
  await verifyUsage(llm.data?.totalRequests)

  for (const label of ['Cache Usage', 'Storage Usage', 'VectorStore Usage']) {
    await expect(page.getByText(label, { exact: true })).toHaveCount(0)
  }

  const kbBin = process.env.KB_STUDIO_KB_BIN
  const platformRoot = process.env.KB_PLATFORM_ROOT
  expect(kbBin, 'Installed Studio Journey must provide its installed kb executable').toBeTruthy()
  expect(platformRoot, 'Installed Studio Journey must identify the platform root for restart').toBeTruthy()
  const kbCreate = join(dirname(kbBin!), 'kb-create')
  expect(kbCreate, 'The installed kb-create launcher must sit beside the installed kb executable').not.toBe(kbBin)
  runProcessSync(kbCreate, ['restart', '--platform-root', platformRoot!, '--json'], {
    timeout: 300_000,
    stdio: 'pipe',
  })

  const persistedAfterRestart = await page.request.get(`${GATEWAY}${projectServicePath(
    projectId, 'rest', `analytics/events?type=${encodeURIComponent(eventType)}&source=${encodeURIComponent(source)}`,
  )}`)
  expect(persistedAfterRestart.ok(), 'The real emitter event must remain queryable after restart').toBe(true)
  const afterPayload = await persistedAfterRestart.json() as { data?: { events?: Array<{ id?: string }> } }
  expect(afterPayload.data?.events?.some(event => event.id === eventId),
    'The same emitted event ID must remain stored after restart').toBe(true)

  const afterStatsResponse = page.waitForResponse(response => response.url().includes('/analytics/stats'))
  const afterLlmResponse = page.waitForResponse(response => response.url().includes('/adapters/llm/usage'))
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Analytics Overview', exact: true })).toBeVisible()
  const afterStats = await (await afterStatsResponse).json() as { data?: { totalEvents?: number } }
  expect(afterStats.data?.totalEvents).toBeGreaterThanOrEqual(stats.data?.totalEvents ?? 0)
  const totalEventsMetricAfterRestart = page.getByText('Total Events', { exact: true }).locator('..')
  await expect(totalEventsMetricAfterRestart).toHaveCount(1)
  await expect(totalEventsMetricAfterRestart.getByText(
    String(afterStats.data?.totalEvents), { exact: true },
  )).toBeVisible()
  const afterLlm = await (await afterLlmResponse).json() as { data?: { totalRequests?: number } }
  await verifyUsage(afterLlm.data?.totalRequests)
})
}

function hasFixtures(...names: string[]): boolean {
  return names.every(name => Boolean(process.env[name]))
}

function requireFixture(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Analytics Studio journey requires ${name} from the installed journey fixture`)
  return value
}

if (hasFixtures('KB_STUDIO_ANALYTICS_EVENT_TYPE', 'KB_STUDIO_ANALYTICS_SOURCE',
  'KB_STUDIO_ANALYTICS_MODEL', 'KB_STUDIO_ANALYTICS_EVENT_ID', 'KB_STUDIO_PROJECT_ID')) {
test('Analytics filters and event details @S-121.2 @S-121.3 @S-121.4 @S-121.5', async ({ page }) => {
  const eventType = requireFixture('KB_STUDIO_ANALYTICS_EVENT_TYPE')
  const source = requireFixture('KB_STUDIO_ANALYTICS_SOURCE')
  const model = requireFixture('KB_STUDIO_ANALYTICS_MODEL')
  const eventId = requireFixture('KB_STUDIO_ANALYTICS_EVENT_ID')
  const projectId = requireFixture('KB_STUDIO_PROJECT_ID')
  await page.addInitScript(id => localStorage.setItem('kb-studio-active-project', id), projectId)

  await page.goto(`${GATEWAY}/analytics/events`)
  await expect(page.getByRole('heading', { name: 'Event Log', exact: true })).toBeVisible()
  await page.getByRole('combobox').nth(0).click()
  await page.getByText(eventType, { exact: true }).last().click()
  await page.getByRole('combobox').nth(1).click()
  await page.getByText(source, { exact: true }).last().click()
  const filteredEvents = page.waitForResponse(response => response.url().includes('/analytics/events?')
    && response.url().includes(`type=${encodeURIComponent(eventType)}`)
    && response.url().includes(`source=${encodeURIComponent(source)}`))
  await page.getByRole('button', { name: 'Refresh', exact: true }).click()
  expect((await filteredEvents).ok()).toBe(true)
  const rows = await page.locator('tbody tr').allTextContents()
  expect(rows.length).toBeGreaterThan(0)
  for (const row of rows) {
    expect(row).toContain(eventType)
    expect(row).toContain(source)
  }
  await page.getByText(eventType, { exact: true }).first().click()
  await expect(page.getByText('Payload', { exact: true })).toBeVisible()
  await expect(page.getByText(source, { exact: true }).last()).toBeVisible()
  await expect(page.getByText(eventId, { exact: false })).toBeVisible()

  await page.goto(`${GATEWAY}/analytics/llm`)
  await expect(page.getByRole('heading', { name: 'LLM Usage Analytics', exact: true })).toBeVisible()
  const sevenDayRequest = page.waitForResponse(response => response.url().includes('/adapters/llm/usage?')
    && response.url().includes('from=') && response.url().includes('to='))
  await page.getByRole('combobox').first().click()
  await page.getByText('Last 7 days', { exact: true }).click()
  expect((await sevenDayRequest).ok()).toBe(true)
  await expect(page.getByText('Daily Usage Trend', { exact: true })).toBeVisible()
  const modelRequest = page.waitForResponse(response => response.url().includes('/adapters/llm/daily-stats?')
    && response.url().includes(`models=${encodeURIComponent(model)}`))
  await page.getByRole('combobox').nth(1).click()
  await page.getByText(model, { exact: true }).last().click()
  expect((await modelRequest).ok()).toBe(true)
  const allModelsRequest = page.waitForResponse(response => response.url().includes('/adapters/llm/daily-stats?')
    && !new URL(response.url()).searchParams.has('models'))
  await page.locator('.ant-select-selection-item-remove').last().click()
  expect((await allModelsRequest).ok()).toBe(true)
})
}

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

  await page.addInitScript(id => localStorage.setItem('kb.workflow.projectId', id), projectId!)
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
  await expect(page.getByLabel('Workflow project')).toHaveValue(projectId!)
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

  await page.getByRole('button', { name: 'Table', exact: true }).click()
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
  const selectProject = async (name: string) => {
    await page.getByRole('combobox', { name: /project/i }).selectOption({ label: name })
    await expect(page.getByText(name, { exact: true })).toBeVisible()
  }

  await page.goto(`${GATEWAY}/`)
  await selectProject(aName)
  for (const path of ['/', '/analytics/overview', '/analytics/events', '/observability/logs']) {
    await page.goto(`${GATEWAY}${path}`)
    await expect(page.getByText(aName, { exact: true })).toBeVisible()
    await expect(page.getByText(aMarker, { exact: false })).toBeVisible()
    await expect(page.getByText(bMarker, { exact: false })).toHaveCount(0)
  }
  await page.goto(`${GATEWAY}/`)
  await selectProject(bName)
  for (const path of ['/', '/analytics/overview', '/analytics/events', '/observability/logs']) {
    await page.goto(`${GATEWAY}${path}`)
    await expect(page.getByText(bName, { exact: true })).toBeVisible()
    await expect(page.getByText(bMarker, { exact: false })).toBeVisible()
    await expect(page.getByText(aMarker, { exact: false })).toHaveCount(0)
  }
  await page.goto(`${GATEWAY}/`)
  await selectProject(aName)
  await expect(page.getByText(aMarker, { exact: false })).toBeVisible()
  await expect(page.getByText(bMarker, { exact: false })).toHaveCount(0)
})
}
