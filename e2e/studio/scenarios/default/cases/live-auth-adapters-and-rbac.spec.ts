/**
 * Live unmocked Studio RBAC E2E specs for S-401.5, S-402.2, S-403.4, and S-403.5.
 *
 * Executed against the real built Gateway + Host + Studio static bundle + real
 * Module Federation v2 remotes via `node e2e/auth/run-adr0062-live.mjs`.
 * ZERO route mocking and ZERO plugin-missing skips.
 */

import { test, expect, type APIRequestContext, type Page } from '@playwright/test'
import { unwrapGatewaySuccess } from '@kb-labs/e2e-shared/auth.js'

const GATEWAY_URL = process.env.ADR0062_GATEWAY_URL ?? 'https://acme.kblabs.test'
const LOCAL_URL = process.env.ADR0062_LOCAL_URL ?? 'https://local.kblabs.test'
const CONTROL_URL = process.env.ADR0062_CONTROL_URL ?? 'http://127.0.0.1:0'
const PROJECT_ALPHA_ID = process.env.ADR0062_PROJECT_ALPHA_ID ?? ''
const PROJECT_BETA_ID = process.env.ADR0062_PROJECT_BETA_ID ?? ''
const PROJECT_SECRET_ID = process.env.ADR0062_PROJECT_SECRET_ID ?? ''

const OWNER_EMAIL = process.env.ADR0062_OWNER_EMAIL ?? 'owner@acme.test'
const OWNER_PASSWORD = process.env.ADR0062_OWNER_PASSWORD ?? 'OwnerPass123!'
const ALICE_EMAIL = process.env.ADR0062_ALICE_EMAIL ?? 'alice@corp.test'
const ALICE_PASSWORD = process.env.ADR0062_ALICE_PASSWORD ?? 'AlicePass123!'
const DANA_EMAIL = process.env.ADR0062_DANA_EMAIL ?? 'dana@corp.test'
const DANA_PASSWORD = process.env.ADR0062_DANA_PASSWORD ?? 'DanaPass123!'
const BOB_EMAIL = process.env.ADR0062_BOB_EMAIL ?? 'bob@corp.test'
const BOB_PASSWORD = process.env.ADR0062_BOB_PASSWORD ?? 'BobPass123!'

interface ProjectListPayload {
  projects?: Array<{ id: string; name?: string }>
}

async function controlGet<T>(request: APIRequestContext, path: string): Promise<T> {
  const res = await request.get(`${CONTROL_URL}${path}`)
  expect(res.ok(), `Control GET ${path} failed with ${res.status()}`).toBeTruthy()
  return (await res.json()) as T
}

async function controlPost(request: APIRequestContext, path: string, data: Record<string, unknown>): Promise<void> {
  const res = await request.post(`${CONTROL_URL}${path}`, { data })
  expect(res.ok(), `Control POST ${path} failed with ${res.status()}`).toBeTruthy()
}

async function loginStudio(page: Page, email: string, password: string): Promise<void> {
  await page.goto(`${GATEWAY_URL}/login`)
  await page.waitForSelector('#email, input[type="email"]')
  await page.fill('#email, input[type="email"]', email)
  await page.fill('#password, input[type="password"]', password)
  await page.click('button[type="submit"]')
  await expect(page).not.toHaveURL(/\/login/, { timeout: 15_000 })
}

async function browserFetchJson<T>(
  page: Page,
  path: string,
  init?: { method?: string; headers?: Record<string, string>; body?: unknown },
): Promise<{ status: number; body: T }> {
  return page.evaluate(
    async ({ targetPath, reqInit }) => {
      const headers: Record<string, string> = { ...(reqInit?.headers ?? {}) }
      if (reqInit?.body !== undefined && !headers['Content-Type']) {
        headers['Content-Type'] = 'application/json'
      }
      const res = await fetch(targetPath, {
        method: reqInit?.method ?? 'GET',
        credentials: 'include',
        headers,
        ...(reqInit?.body !== undefined ? { body: JSON.stringify(reqInit.body) } : {}),
      })
      const body = await res.json().catch(() => null)
      return { status: res.status, body }
    },
    { targetPath: path, reqInit: init },
  ) as Promise<{ status: number; body: T }>
}

async function listProjects(page: Page): Promise<Array<{ id: string; name?: string }>> {
  const res = await browserFetchJson<unknown>(page, '/api/v1/projects')
  expect(res.status).toBe(200)
  const payload = unwrapGatewaySuccess<ProjectListPayload | Array<{ id: string; name?: string }>>(res.body)
  if (Array.isArray(payload)) return payload
  return Array.isArray(payload?.projects) ? payload.projects : []
}

async function switchActiveProject(page: Page, projectName: string): Promise<void> {
  const switcher = page.locator('button[aria-label^="Active project:"]').first()
  await expect(switcher).toBeVisible({ timeout: 10_000 })
  await switcher.click()
  await page.getByRole('menuitem', { name: projectName }).or(page.getByText(projectName, { exact: true })).last().click()
}

test('Project Access UI refreshes contractor-bob access immediately after grant, exclude, and restore inheritance @S-401.5', async ({ browser }) => {
  const ownerCtx = await browser.newContext({ ignoreHTTPSErrors: true })
  const bobCtx = await browser.newContext({ ignoreHTTPSErrors: true })
  try {
    const ownerPage = await ownerCtx.newPage()
    const bobPage = await bobCtx.newPage()

    await loginStudio(ownerPage, OWNER_EMAIL, OWNER_PASSWORD)
    await loginStudio(bobPage, BOB_EMAIL, BOB_PASSWORD)

    // Initially contractor-bob (guest) sees zero projects.
    expect(await listProjects(bobPage)).toHaveLength(0)

    // Owner grants contractor-bob explicit developer access on private project-secret via Studio UI.
    await ownerPage.goto(`${GATEWAY_URL}/projects/${encodeURIComponent(PROJECT_SECRET_ID)}/access`)
    await expect(ownerPage.locator('#project-member-user')).toBeVisible({ timeout: 10_000 })
    await ownerPage.fill('#project-member-user', 'usr-bob')
    await ownerPage.getByRole('button', { name: 'Grant access' }).click()
    await expect(ownerPage.getByRole('status')).toContainText(/Granted project access to usr-bob/i, { timeout: 10_000 })

    // Without re-login, contractor-bob immediately sees project-secret (and NOT alpha/beta).
    const afterGrant = await listProjects(bobPage)
    const afterGrantIds = afterGrant.map((p) => p.id)
    expect(afterGrantIds).toContain(PROJECT_SECRET_ID)
    expect(afterGrantIds).not.toContain(PROJECT_ALPHA_ID)
    expect(afterGrantIds).not.toContain(PROJECT_BETA_ID)

    // Owner excludes usr-bob from project-secret -> instant revocation without re-login.
    const bobRow = ownerPage.locator('tr', { hasText: 'usr-bob' }).first()
    await bobRow.getByRole('button', { name: 'Exclude from project' }).click()
    await expect(ownerPage.getByRole('status')).toContainText(/Excluded/i, { timeout: 10_000 })
    expect(await listProjects(bobPage)).toHaveLength(0)

    // Owner restores inheritance on project-secret (remains private/guest -> zero access, UI updates cleanly).
    await bobRow.getByRole('button', { name: 'Restore inheritance' }).click()
    await expect(ownerPage.getByRole('status')).toContainText(/Restored inherited access/i, { timeout: 10_000 })
    await expect(bobRow.getByText('Inherited', { exact: true })).toBeVisible()
  } finally {
    await ownerCtx.close()
    await bobCtx.close()
  }
})

test('Switching from project-alpha to project-beta hides demo-plain in sidebar/palette, renders ForbiddenPage, and returns 403 on widget JS @S-402.2', async ({ page, context }) => {
  await context.clearCookies()
  await page.addInitScript((alphaId) => {
    window.localStorage.setItem('kb-studio-active-project', alphaId)
  }, PROJECT_ALPHA_ID)

  await loginStudio(page, ALICE_EMAIL, ALICE_PASSWORD)

  // Verify registry on project-alpha includes @kb-labs/demo-plain.
  const alphaRegRes = await browserFetchJson<unknown>(
    page,
    `/api/v1/projects/${encodeURIComponent(PROJECT_ALPHA_ID)}/rest/studio/registry`,
  )
  expect(alphaRegRes.status).toBe(200)
  const alphaReg = unwrapGatewaySuccess<{ plugins: Array<{ pluginId: string }> }>(alphaRegRes.body)
  expect(alphaReg.plugins.some((p) => p.pluginId === '@kb-labs/demo-plain')).toBe(true)

  // Open the Apps sidebar panel and verify Demo Plain is shown on project-alpha.
  await page.getByRole('menuitem', { name: 'Apps' }).click()
  await expect(page.getByText('Demo Plain').first()).toBeVisible({ timeout: 10_000 })

  // Command palette shows Demo Plain on project-alpha.
  const searchBtn = page.getByRole('button', { name: /Search/i }).first()
  await searchBtn.click()
  await expect(page.getByText('Demo Plain').last()).toBeVisible({ timeout: 5_000 })
  await page.keyboard.press('Escape')

  // Opening /p/demo-plain on project-alpha loads the real federated page and succeeds on GET + POST.
  await page.getByText('Demo Plain').first().click()
  await expect(page.getByTestId('demo-plain-page')).toBeVisible({ timeout: 15_000 })
  await expect(page.getByTestId('demo-plain-status')).toContainText('GET:200 POST:200', { timeout: 10_000 })

  // Switch active project to project-beta via the real ProjectContextSelector.
  await switchActiveProject(page, 'project-beta')

  // Verify registry on project-beta omits @kb-labs/demo-plain.
  const betaRegRes = await browserFetchJson<unknown>(
    page,
    `/api/v1/projects/${encodeURIComponent(PROJECT_BETA_ID)}/rest/studio/registry`,
  )
  expect(betaRegRes.status).toBe(200)
  const betaReg = unwrapGatewaySuccess<{ plugins: Array<{ pluginId: string }> }>(betaRegRes.body)
  expect(betaReg.plugins.some((p) => p.pluginId === '@kb-labs/demo-plain')).toBe(false)

  // Direct route /p/demo-plain under project-beta renders <ForbiddenPage /> (403).
  await expect(page.getByTestId('forbidden-page')).toBeVisible({ timeout: 10_000 })

  // Command palette hides Demo Plain under project-beta.
  await searchBtn.click()
  await expect(page.getByRole('dialog').getByText('Demo Plain')).toHaveCount(0)
  await page.keyboard.press('Escape')

  // Verify authorized widget JS on project-alpha is served with Cache-Control: private, no-store.
  const alphaRegData = unwrapGatewaySuccess<{ plugins: Array<{ pluginId: string; remoteEntryUrl: string }> }>(alphaRegRes.body)
  const demoEntry = alphaRegData.plugins.find((p) => p.pluginId === '@kb-labs/demo-plain')
  expect(demoEntry).toBeTruthy()
  const alphaWidgetCheck = await page.evaluate(async (url) => {
    const res = await fetch(url, { credentials: 'include' })
    return { status: res.status, cacheControl: res.headers.get('cache-control') }
  }, demoEntry!.remoteEntryUrl)
  expect(alphaWidgetCheck.status).toBe(200)
  expect(alphaWidgetCheck.cacheControl).toBe('private, no-store')

  // Widget JS request under project-beta returns HTTP 403 KB_AUTH_FORBIDDEN.
  const widgetRes = await browserFetchJson<{ error?: { code?: string } }>(
    page,
    `/api/v1/projects/${encodeURIComponent(PROJECT_BETA_ID)}/rest/plugins/@kb-labs/demo-plain/widgets/remoteEntry.js`,
  )
  expect(widgetRes.status).toBe(403)
  expect(widgetRes.body?.error?.code).toBe('KB_AUTH_FORBIDDEN')
})

test('Federated usePermissions() clears stale privileged controls during rapid project switching with delayed responses @S-403.4', async ({ browser, request }) => {
  const aliceCtx = await browser.newContext({ ignoreHTTPSErrors: true })
  const danaCtx = await browser.newContext({ ignoreHTTPSErrors: true })
  try {
    // 1. dev-alice on project-alpha has access only -> never sees privileged controls.
    const alicePage = await aliceCtx.newPage()
    await alicePage.addInitScript((alphaId) => {
      window.localStorage.setItem('kb-studio-active-project', alphaId)
    }, PROJECT_ALPHA_ID)
    await loginStudio(alicePage, ALICE_EMAIL, ALICE_PASSWORD)
    await alicePage.goto(`${GATEWAY_URL}/p/release-pro`)
    await expect(alicePage.getByTestId('release-pro-page')).toBeVisible({ timeout: 15_000 })
    await expect(alicePage.getByTestId('force-push-toggle')).toHaveCount(0)
    await expect(alicePage.getByTestId('approve-button')).toHaveCount(0)

    // 2. lead-dana on project-alpha sees Approve Production + ForcePushToggle.
    const danaPage = await danaCtx.newPage()
    await danaPage.addInitScript((alphaId) => {
      window.localStorage.setItem('kb-studio-active-project', alphaId)
    }, PROJECT_ALPHA_ID)
    await loginStudio(danaPage, DANA_EMAIL, DANA_PASSWORD)
    await danaPage.goto(`${GATEWAY_URL}/p/release-pro`)
    await expect(danaPage.getByTestId('release-pro-page')).toBeVisible({ timeout: 15_000 })
    await expect(danaPage.getByTestId('force-push-toggle')).toBeVisible()
    await expect(danaPage.getByTestId('approve-button')).toBeVisible()

    // Arm a real server-side hold gate on project-alpha /auth/permissions (ZERO page.route).
    await controlPost(request, '/permission-gate', { projectId: PROJECT_ALPHA_ID })

    // Step 1: alpha -> beta (settles cleanly with no privileged controls).
    const firstBetaRes = danaPage.waitForResponse(
      (res) => res.url().includes('/auth/permissions') && res.url().includes(`projectId=${encodeURIComponent(PROJECT_BETA_ID)}`),
    )
    await switchActiveProject(danaPage, 'project-beta')
    expect((await firstBetaRes).status()).toBe(200)
    await expect(danaPage.getByTestId('force-push-toggle')).toHaveCount(0, { timeout: 10_000 })
    await expect(danaPage.getByTestId('approve-button')).toHaveCount(0)

    // Step 2: beta -> alpha, and CONFIRM the delayed alpha /auth/permissions request is genuinely in-flight on the server.
    const alphaReqPromise = danaPage.waitForRequest(
      (req) => req.url().includes('/auth/permissions') && req.url().includes(`projectId=${encodeURIComponent(PROJECT_ALPHA_ID)}`),
    )
    let betaSettledAt: number | null = null
    let seq = 0
    const alphaOutcomePromise: Promise<{ kind: 'response' | 'aborted' | 'pending'; order: number | null }> = Promise.race([
      danaPage
        .waitForResponse(
          (res) => res.url().includes('/auth/permissions') && res.url().includes(`projectId=${encodeURIComponent(PROJECT_ALPHA_ID)}`),
          { timeout: 10_000 },
        )
        .then(() => ({ kind: 'response' as const, order: ++seq }))
        .catch(() => ({ kind: 'pending' as const, order: null })),
      danaPage
        .waitForEvent('requestfailed', {
          predicate: (req) =>
            req.url().includes('/auth/permissions') && req.url().includes(`projectId=${encodeURIComponent(PROJECT_ALPHA_ID)}`),
          timeout: 10_000,
        })
        .then(() => ({ kind: 'aborted' as const, order: ++seq }))
        .catch(() => ({ kind: 'pending' as const, order: null })),
    ])
    await switchActiveProject(danaPage, 'project-alpha')
    await alphaReqPromise
    await expect
      .poll(async () => (await controlGet<{ pendingCount: number }>(request, '/permission-gate')).pendingCount, {
        timeout: 5_000,
      })
      .toBeGreaterThanOrEqual(1)

    // While alpha is STILL held in-flight, privileged controls must stay absent.
    await expect(danaPage.getByTestId('force-push-toggle')).toHaveCount(0)
    await expect(danaPage.getByTestId('approve-button')).toHaveCount(0)

    // Step 3: alpha -> beta while alpha is in-flight. Wait for beta to settle completely.
    const secondBetaRes = danaPage.waitForResponse(
      (res) => res.url().includes('/auth/permissions') && res.url().includes(`projectId=${encodeURIComponent(PROJECT_BETA_ID)}`),
    )
    await switchActiveProject(danaPage, 'project-beta')
    expect((await secondBetaRes).status()).toBe(200)
    betaSettledAt = ++seq
    await expect(danaPage.getByTestId('force-push-toggle')).toHaveCount(0, { timeout: 10_000 })
    await expect(danaPage.getByTestId('approve-button')).toHaveCount(0)

    // Step 4: Release the held stale alpha response now that beta has settled.
    await controlPost(request, '/permission-gate', { release: true })
    const alphaOutcome = await alphaOutcomePromise
    expect(alphaOutcome.kind).not.toBe('pending')
    if (alphaOutcome.kind === 'response') {
      expect(alphaOutcome.order).toBeGreaterThan(betaSettledAt!)
    }

    // Stale alpha response must never overwrite beta controls.
    await danaPage.waitForTimeout(300)
    await expect(danaPage.getByTestId('release-pro-page')).toBeVisible()
    await expect(danaPage.getByTestId('force-push-toggle')).toHaveCount(0)
    await expect(danaPage.getByTestId('approve-button')).toHaveCount(0)
  } finally {
    await controlPost(request, '/permission-gate', { clear: true })
    await controlPost(request, '/permission-delay', { clear: true })
    await aliceCtx.close()
    await danaCtx.close()
  }
})

test('Real local-mode browser and backend honor wildcard * and localSimulatePermissions restriction @S-403.5', async ({ page, request }) => {
  await controlPost(request, '/local-simulate-permissions', { permissions: null })
  try {
    await page.addInitScript((alphaId) => {
      window.localStorage.setItem('kb-studio-active-project', alphaId)
    }, PROJECT_ALPHA_ID)

    // Default local mode: wildcard '*' grants ForcePushToggle in browser and HTTP 200 on --force publish.
    await page.goto(`${LOCAL_URL}/p/release-pro`)
    await expect(page.getByTestId('release-pro-page')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId('force-push-toggle')).toBeVisible()

    const allowedRes = await browserFetchJson<unknown>(
      page,
      `/api/v1/projects/${encodeURIComponent(PROJECT_ALPHA_ID)}/rest/plugins/@acme/release-pro/publish`,
      { method: 'POST', body: { force: true } },
    )
    expect(allowedRes.status).toBe(200)

    const allowedForceRouteRes = await browserFetchJson<unknown>(
      page,
      `/api/v1/projects/${encodeURIComponent(PROJECT_ALPHA_ID)}/rest/plugins/@acme/release-pro/force-publish`,
      { method: 'POST', body: {} },
    )
    expect(allowedForceRouteRes.status).toBe(200)

    // Restrict local mode via policy.localSimulatePermissions -> browser hides ForcePushToggle and backend returns 403.
    await controlPost(request, '/local-simulate-permissions', {
      permissions: ['projects:read', 'plugin:@acme/release-pro:access'],
    })

    await page.reload()
    await expect(page.getByTestId('release-pro-page')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId('force-push-toggle')).toHaveCount(0)

    const restrictedRegRes = await browserFetchJson<unknown>(
      page,
      `/api/v1/projects/${encodeURIComponent(PROJECT_ALPHA_ID)}/rest/studio/registry`,
    )
    expect(restrictedRegRes.status).toBe(200)
    const restrictedReg = unwrapGatewaySuccess<{ plugins: Array<{ pluginId: string }> }>(restrictedRegRes.body)
    expect(restrictedReg.plugins.some((p) => p.pluginId === '@acme/release-pro')).toBe(true)
    expect(restrictedReg.plugins.some((p) => p.pluginId === '@kb-labs/demo-plain')).toBe(false)

    const deniedRes = await browserFetchJson<{ error?: { code?: string } }>(
      page,
      `/api/v1/projects/${encodeURIComponent(PROJECT_ALPHA_ID)}/rest/plugins/@acme/release-pro/publish`,
      { method: 'POST', body: { force: true } },
    )
    expect(deniedRes.status).toBe(403)
    expect(deniedRes.body?.error?.code).toBe('KB_AUTH_FORBIDDEN')

    const deniedForceRouteRes = await browserFetchJson<{ error?: { code?: string } }>(
      page,
      `/api/v1/projects/${encodeURIComponent(PROJECT_ALPHA_ID)}/rest/plugins/@acme/release-pro/force-publish`,
      { method: 'POST', body: {} },
    )
    expect(deniedForceRouteRes.status).toBe(403)
    expect(deniedForceRouteRes.body?.error?.code).toBe('KB_AUTH_FORBIDDEN')

    // H12: explicit empty localSimulatePermissions: [] denies even Tier-1 plugin access (never falls back to '*').
    await controlPost(request, '/local-simulate-permissions', { permissions: [] })

    const emptyRegRes = await browserFetchJson<unknown>(
      page,
      `/api/v1/projects/${encodeURIComponent(PROJECT_ALPHA_ID)}/rest/studio/registry`,
    )
    expect(emptyRegRes.status).toBe(200)
    const emptyReg = unwrapGatewaySuccess<{ plugins: Array<{ pluginId: string }> }>(emptyRegRes.body)
    expect(emptyReg.plugins).toHaveLength(0)

    const emptyWidgetRes = await browserFetchJson<{ error?: { code?: string } }>(
      page,
      `/api/v1/projects/${encodeURIComponent(PROJECT_ALPHA_ID)}/rest/plugins/@acme/release-pro/widgets/remoteEntry.js`,
    )
    expect(emptyWidgetRes.status).toBe(403)
    expect(emptyWidgetRes.body?.error?.code).toBe('KB_AUTH_FORBIDDEN')

    const emptyPublishRes = await browserFetchJson<{ error?: { code?: string } }>(
      page,
      `/api/v1/projects/${encodeURIComponent(PROJECT_ALPHA_ID)}/rest/plugins/@acme/release-pro/publish`,
      { method: 'POST', body: { force: false } },
    )
    expect(emptyPublishRes.status).toBe(403)
    expect(emptyPublishRes.body?.error?.code).toBe('KB_AUTH_FORBIDDEN')

    await page.reload()
    await expect(page.getByTestId('release-pro-page')).toHaveCount(0)
    await expect(page.getByTestId('force-push-toggle')).toHaveCount(0)
  } finally {
    await controlPost(request, '/local-simulate-permissions', { permissions: null })
  }
})
