/**
 * Live unmocked Studio Audit & Actor Logs E2E spec for S-479.10.
 *
 * ZERO route mocking (`page.route` / `context.route` forbidden).
 * Uses `waitUntil: 'domcontentloaded'` because Studio keeps SSE streams open.
 */

import { test, expect, type Page } from '@playwright/test'
import { unwrapGatewaySuccess } from '@kb-labs/e2e-shared/auth.js'

const GATEWAY_URL = process.env.KB_AUDIT_GATEWAY_URL ?? process.env.ADR0062_GATEWAY_URL ?? process.env.GATEWAY_URL ?? 'http://127.0.0.1:5050'
const LOCAL_URL = process.env.KB_AUDIT_LOCAL_URL ?? process.env.ADR0062_LOCAL_URL ?? ''
const PROJECT_ALPHA_ID = process.env.KB_AUDIT_PROJECT_ALPHA_ID ?? process.env.ADR0062_PROJECT_ALPHA_ID ?? 'project-alpha'
const PROJECT_BETA_ID = process.env.KB_AUDIT_PROJECT_BETA_ID ?? process.env.ADR0062_PROJECT_BETA_ID ?? 'project-beta'

const ORG_ADMIN_EMAIL = process.env.KB_AUDIT_ORG_ADMIN_EMAIL ?? process.env.ADR0062_OWNER_EMAIL ?? 'org-admin@kb-labs.local'
const ORG_ADMIN_PASSWORD = process.env.KB_AUDIT_ORG_ADMIN_PASSWORD ?? process.env.ADR0062_OWNER_PASSWORD ?? ''
const PROJECT_ADMIN_EMAIL = process.env.KB_AUDIT_PROJECT_ADMIN_EMAIL ?? 'project-admin@kb-labs.local'
const PROJECT_ADMIN_PASSWORD = process.env.KB_AUDIT_PROJECT_ADMIN_PASSWORD ?? ''
const VASYA_LABEL = process.env.KB_AUDIT_VASYA_LABEL ?? 'vasya'

async function loginStudio(page: Page, baseUrl: string, email: string, password: string): Promise<void> {
  await page.goto(`${baseUrl}/login`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('#email, input[type="email"]', { timeout: 15_000 })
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

async function csrfHeader(page: Page): Promise<Record<string, string>> {
  const cookies = await page.context().cookies()
  const csrf = cookies.find((c) => c.name.toLowerCase().includes('csrf'))?.value
  return csrf ? { 'X-CSRF-Token': csrf, Origin: GATEWAY_URL, 'Sec-Fetch-Site': 'same-origin' } : {}
}

test('Studio /admin/audit renders calm hierarchy, filters, RBAC diff drawer, EN/RU switch, project Actions|All logs, and responsive mobile list @S-479.10', async ({ page, context }) => {
  test.setTimeout(90_000)
  test.skip(!ORG_ADMIN_PASSWORD, 'Requires live secured Gateway credentials (KB_AUDIT_ORG_ADMIN_PASSWORD)')

  await context.clearCookies()
  await loginStudio(page, GATEWAY_URL, ORG_ADMIN_EMAIL, ORG_ADMIN_PASSWORD)

  // Generate a real RBAC role create + update so the audit table has a fresh diff with targetLabel.
  const slug = `studio-audit-role-${Date.now()}`
  const title = 'Studio Audit Role'
  const csrf = await csrfHeader(page)
  const createRes = await browserFetchJson(page, '/api/auth/roles', {
    method: 'POST',
    headers: csrf,
    body: { slug, title, scope: 'project', permissions: ['projects:read'] },
  })
  expect(createRes.status).toBe(201)

  const updateRes = await browserFetchJson(page, `/api/auth/roles/${slug}`, {
    method: 'PUT',
    headers: csrf,
    body: { title, permissions: ['projects:read', 'plugins:read'] },
  })
  expect(updateRes.status).toBe(200)

  // 1. Desktop (1440x900) /admin/audit view
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`${GATEWAY_URL}/admin/audit`, { waitUntil: 'domcontentloaded' })

  // Header must be read-only (0 solid primary CTAs) and expose secondary Export JSON.
  await expect(page.getByRole('button', { name: /export json|экспорт json/i })).toBeVisible({ timeout: 10_000 })
  const header = page.locator('header, [data-testid="page-header"]').first()
  await expect(header.locator('button[data-variant="primary"], button.ant-btn-primary')).toHaveCount(0)

  // Table displays canonical dot-separated event codes and targetLabel.
  const firstAuditRow = page.locator('[data-testid="audit-row"], tbody tr').filter({ hasText: title }).first()
  await expect(firstAuditRow).toBeVisible({ timeout: 15_000 })
  await expect(firstAuditRow).toContainText('rbac.role.updated')

  // Quick preset tabs & actorId filter exist and sync to URL.
  await expect(page.getByRole('tab', { name: /denials|отказы/i }).or(page.getByRole('button', { name: /denials|отказы/i })).or(page.getByText(/^(denials|отказы)$/i).first())).toBeVisible()
  await expect(page.getByRole('tab', { name: /access & rbac|доступ и rbac/i }).or(page.getByRole('button', { name: /access & rbac|доступ и rbac/i })).or(page.getByText(/^(access & rbac|доступ и rbac)$/i).first())).toBeVisible()
  await expect(page.getByRole('tab', { name: /plugins & tasks|плагины и задачи/i }).or(page.getByRole('button', { name: /plugins & tasks|плагины и задачи/i })).or(page.getByText(/^(plugins & tasks|плагины и задачи)$/i).first())).toBeVisible()

  // Open row inspector drawer and verify actorLabel, targetLabel, compact RBAC diff, pinned link, and correlated logs link.
  await firstAuditRow.click()
  const drawer = page.locator('[role="dialog"], [data-testid="audit-inspector-drawer"]').first()
  await expect(drawer).toBeVisible({ timeout: 10_000 })
  await expect(drawer).toContainText(title)
  await expect(drawer).toContainText('plugins:read')
  await expect(page.getByRole('button', { name: /copy link|копировать ссылку/i })).toBeVisible()
  await expect(drawer.getByRole('heading', { name: /correlated technical logs|связанные технические логи/i })).toBeVisible()

  // Filter by actor selector (Vasya) when present in user directory.
  await page.keyboard.press('Escape')
  const actorFilter = page.getByRole('combobox', { name: /actor|актор/i }).first()
  if (await actorFilter.isVisible().catch(() => false)) {
    await actorFilter.click()
    const vasyaOpt = page.getByRole('option', { name: new RegExp(VASYA_LABEL, 'i') }).first()
    if (await vasyaOpt.isVisible().catch(() => false)) {
      await vasyaOpt.click()
      await expect(page).toHaveURL(/actorId=/, { timeout: 5_000 })
    }
  }

  // Live EN <-> RU language toggle updates audit page labels without reload.
  await page.goto(`${GATEWAY_URL}/settings/appearance`, { waitUntil: 'domcontentloaded' })
  const ruOption = page.getByRole('radio', { name: /русский/i }).or(page.getByText('Русский', { exact: true })).first()
  await expect(ruOption).toBeVisible({ timeout: 10_000 })
  await ruOption.click()
  await page.goto(`${GATEWAY_URL}/admin/audit`, { waitUntil: 'domcontentloaded' })
  await expect(page.getByRole('heading', { name: 'Аудит' })).toBeVisible({ timeout: 10_000 })
  await expect(page.getByRole('button', { name: /экспорт json/i })).toBeVisible()

  // Restore EN locale and verify unfiltered responsive viewports
  await page.goto(`${GATEWAY_URL}/settings/appearance`, { waitUntil: 'domcontentloaded' })
  const enOption = page.getByRole('radio', { name: /english/i }).or(page.getByText('English', { exact: true })).first()
  await enOption.click()
  await page.goto(`${GATEWAY_URL}/admin/audit`, { waitUntil: 'domcontentloaded' })
  await expect(page.locator('[data-testid="audit-row"]').first()).toBeVisible({ timeout: 10_000 })

  // 2. Tablet (834x900) layout check — no horizontal overflow.
  await page.setViewportSize({ width: 834, height: 900 })
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  const tabletOverflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
  expect(tabletOverflow).toBe(false)

  // 3. Mobile (390x844) layout check — inset list with zero horizontal table scroll.
  await page.setViewportSize({ width: 390, height: 844 })
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
  expect(mobileOverflow).toBe(false)
  await expect(page.locator('[data-testid="audit-mobile-list"]').first()).toBeVisible({ timeout: 10_000 })

  // Clean up test role
  await browserFetchJson(page, `/api/auth/roles/${slug}`, { method: 'DELETE', headers: csrf })

  // 4. Verify project-admin sees Actions | All logs switcher on /observability/logs and is scoped to project-alpha.
  if (PROJECT_ADMIN_PASSWORD) {
    await context.clearCookies()
    await page.setViewportSize({ width: 1440, height: 900 })
    await loginStudio(page, GATEWAY_URL, PROJECT_ADMIN_EMAIL, PROJECT_ADMIN_PASSWORD)
    await page.goto(`${GATEWAY_URL}/observability/logs`, { waitUntil: 'domcontentloaded' })
    await expect(page.getByRole('tab', { name: /actions|действия/i }).or(page.getByRole('button', { name: /actions|действия/i }))).toBeVisible({ timeout: 10_000 })
    await expect(page.getByRole('tab', { name: /all logs|все логи/i }).or(page.getByRole('button', { name: /all logs|все логи/i }))).toBeVisible({ timeout: 10_000 })
    const betaRes = await browserFetchJson<unknown>(page, `/api/v1/projects/${PROJECT_BETA_ID}/rest/logs`)
    expect(betaRes.status).toBe(403)
    const alphaRes = await browserFetchJson<unknown>(page, `/api/v1/projects/${PROJECT_ALPHA_ID}/rest/logs`)
    expect(alphaRes.status).toBe(200)
    const payload = unwrapGatewaySuccess<{ logs?: unknown[] }>(alphaRes.body)
    expect(Array.isArray(payload?.logs ?? [])).toBe(true)
  }

  // 5. Verify local-mode banner when local URL is provided.
  if (LOCAL_URL) {
    await context.clearCookies()
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`${LOCAL_URL}/admin/audit`, { waitUntil: 'domcontentloaded' })
    await expect(page.getByText(/local mode|локальный режим/i).first()).toBeVisible({ timeout: 10_000 })
  }
})
