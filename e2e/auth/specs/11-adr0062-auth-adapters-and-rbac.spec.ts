/**
 * ADR-0063 Auth Adapters, Trusted Proxy SSO, Linking Guards, Group Sync & Break-Glass Recovery.
 *
 * Executed against the real built Gateway + Host + Studio static bundle + HTTPS IdP
 * via `node e2e/auth/run-adr0062-live.mjs`. ZERO route mocking.
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { test, expect, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test'
import { unwrapGatewaySuccess } from '@kb-labs/e2e-shared/auth.js'

const GATEWAY_URL = process.env.ADR0062_GATEWAY_URL ?? 'https://acme.kblabs.test'
const PROXY_URL = process.env.ADR0062_PROXY_URL ?? 'https://acme.kblabs.test:8443'
const PROXY_LOOPBACK_URL = `https://127.0.0.1:${process.env.ADR0062_PROXY_HTTPS_PORT ?? '4444'}`
const PROXY_HOST = 'acme.kblabs.test:8443'
const CONTROL_URL = process.env.ADR0062_CONTROL_URL ?? 'http://127.0.0.1:0'
const PROJECT_ALPHA_ID = process.env.ADR0062_PROJECT_ALPHA_ID ?? ''
const OWNER_EMAIL = process.env.ADR0062_OWNER_EMAIL ?? 'owner@acme.test'
const OWNER_PASSWORD = process.env.ADR0062_OWNER_PASSWORD ?? 'OwnerPass123!'
const VICTIM_EMAIL = process.env.ADR0062_VICTIM_EMAIL ?? 'victim@corp.test'
const LDAP_USERNAME = process.env.ADR0062_LDAP_USERNAME ?? 'ivanov'
const LDAP_PASSWORD = process.env.ADR0062_LDAP_PASSWORD ?? 'LdapPass123!'
const LDAP_OTP = process.env.ADR0062_LDAP_OTP ?? '123456'
const SSO_NAMESPACE_ID = process.env.ADR0062_SSO_NAMESPACE_ID ?? ''

async function controlGet<T>(request: APIRequestContext, path: string): Promise<T> {
  const res = await request.get(`${CONTROL_URL}${path}`)
  expect(res.ok(), `Control GET ${path} failed with ${res.status()}`).toBeTruthy()
  return (await res.json()) as T
}

async function controlPost<T>(request: APIRequestContext, path: string, data: Record<string, unknown>): Promise<T> {
  const res = await request.post(`${CONTROL_URL}${path}`, { data })
  expect(res.ok(), `Control POST ${path} failed with ${res.status()}`).toBeTruthy()
  return (await res.json()) as T
}

async function cookieMap(context: BrowserContext): Promise<Record<string, string>> {
  const cookies = await context.cookies()
  return Object.fromEntries(cookies.map((c) => [c.name, c.value]))
}

function cookieHeader(cookies: Record<string, string>): string {
  return Object.entries(cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ')
}

async function loginEmailPassword(page: Page, email: string, password: string): Promise<void> {
  await page.goto(`${GATEWAY_URL}/login`)
  await page.waitForSelector('input[type="email"], input#email')
  await page.fill('input[type="email"], input#email', email)
  await page.fill('input[type="password"], input#password', password)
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

test('Studio dynamic corp-ldap credentials form sets Strict cookies and loads shell @S-398.2', async ({ page, context }) => {
  await context.clearCookies()
  await page.goto(`${GATEWAY_URL}/login`)

  // Select the Corporate LDAP provider from the segmented selector discovered via /api/auth/providers.
  const ldapOption = page.getByText('Corporate LDAP', { exact: true })
  await expect(ldapOption).toBeVisible({ timeout: 10_000 })
  await ldapOption.click()

  // Studio dynamically renders adapter-declared username, password, and otp fields.
  await expect(page.locator('#username')).toBeVisible()
  await expect(page.locator('#password')).toBeVisible()
  await expect(page.locator('#otp')).toBeVisible()

  // Passively observe the outgoing login request body (no mocking).
  const loginReqPromise = page.waitForRequest(
    (req) => req.url().includes('/api/auth/login') && req.method() === 'POST',
  )

  await page.fill('#username', LDAP_USERNAME)
  await page.fill('#password', LDAP_PASSWORD)
  await page.fill('#otp', LDAP_OTP)
  await page.click('button[type="submit"]')

  const loginReq = await loginReqPromise
  const sentBody = loginReq.postDataJSON() as {
    providerId?: string
    credentials?: Record<string, string>
  }
  expect(sentBody.providerId).toBe('corp-ldap')
  expect(sentBody.credentials).toEqual({
    username: LDAP_USERNAME,
    password: LDAP_PASSWORD,
    otp: LDAP_OTP,
  })

  await expect(page).not.toHaveURL(/\/login/, { timeout: 15_000 })

  const cookies = await context.cookies()
  const byName = Object.fromEntries(cookies.map((c) => [c.name, c]))
  expect(byName['kb_access']?.httpOnly).toBe(true)
  expect(byName['kb_access']?.secure).toBe(true)
  expect(byName['kb_access']?.sameSite).toBe('Strict')
  expect(byName['kb_refresh']?.httpOnly).toBe(true)
  expect(byName['kb_refresh']?.secure).toBe(true)
  expect(byName['kb_refresh']?.sameSite).toBe('Strict')
  expect(byName['kb_csrf']?.httpOnly).toBe(false)
  expect(byName['kb_csrf']?.secure).toBe(true)
  expect(byName['kb_csrf']?.sameSite).toBe('Strict')

  const meRes = await browserFetchJson<unknown>(page, '/api/auth/me')
  expect(meRes.status).toBe(200)
  const me = unwrapGatewaySuccess<{ userId: string }>(meRes.body)
  expect(me.userId).toBe('usr-ldap-ivanov')
})

test('Header-SSO enforces CSRF, denies un-elevated IAM mutations, and rejects dual-principal conflicts @S-398.14', async ({ browser, request }) => {
  await controlPost(request, '/proxy', {
    enabled: true,
    user: 'proxy-alice-ext',
    email: 'proxy-alice@corp.test',
    upstreamLogoutUrl: null,
  })

  // Ambient proxy browser context (no local login; reverse proxy injects x-auth-request-* headers).
  const proxyCtx = await browser.newContext({ ignoreHTTPSErrors: true })
  const ownerCtx = await browser.newContext({ ignoreHTTPSErrors: true })
  try {
    const proxyPage = await proxyCtx.newPage()
    const meRes = await request.get(`${PROXY_LOOPBACK_URL}/api/auth/me`, {
      headers: { Host: PROXY_HOST },
    })
    expect(meRes.status()).toBe(200)
    const me = unwrapGatewaySuccess<{ userId: string }>(await meRes.json())
    expect(me.userId).toBe('usr-proxy-alice')

    // 1. Cross-origin state-mutating POST without X-CSRF-Token / matching Origin -> 403.
    const csrfFail = await request.post(`${PROXY_LOOPBACK_URL}/api/auth/roles`, {
      headers: {
        Host: PROXY_HOST,
        Origin: 'https://evil.example.test',
        'Content-Type': 'application/json',
      },
      data: { slug: 'csrf-probe', title: 'CSRF Probe', scope: 'project', permissions: ['projects:read'] },
    })
    expect(csrfFail.status()).toBe(403)
    const csrfBody = (await csrfFail.json()) as { error?: { code?: string } }
    expect(csrfBody.error?.code).toBe('KB_AUTH_FORBIDDEN')

    // 2. Ambient-proxy IAM role mutation even WITH CSRF token but without step-up -> 403.
    await proxyPage.goto(`${PROXY_URL}/`)
    const proxyCookies = await cookieMap(proxyCtx)
    const iamFail = await request.post(`${PROXY_LOOPBACK_URL}/api/auth/roles`, {
      headers: {
        Host: PROXY_HOST,
        Origin: PROXY_URL,
        ...(proxyCookies['kb_csrf'] ? { 'X-CSRF-Token': proxyCookies['kb_csrf'] } : {}),
        Cookie: cookieHeader(proxyCookies),
        'Content-Type': 'application/json',
      },
      data: { slug: 'proxy-iam-probe', title: 'Proxy IAM Probe', scope: 'project', permissions: ['projects:read'] },
    })
    expect(iamFail.status()).toBe(403)
    const iamBody = (await iamFail.json()) as { error?: { code?: string } }
    expect(iamBody.error?.code).toBe('KB_AUTH_FORBIDDEN')

    // 3. Dual-principal conflict: Owner's valid kb_access cookie sent through proxy asserting proxy-alice -> 401.
    const ownerPage = await ownerCtx.newPage()
    await loginEmailPassword(ownerPage, OWNER_EMAIL, OWNER_PASSWORD)
    const ownerCookies = await cookieMap(ownerCtx)
    expect(ownerCookies['kb_access']).toBeTruthy()

    const conflictRes = await request.get(`${PROXY_LOOPBACK_URL}/api/auth/me`, {
      headers: {
        Host: PROXY_HOST,
        Cookie: cookieHeader(ownerCookies),
      },
    })
    expect(conflictRes.status()).toBe(401)
  } finally {
    await proxyCtx.close()
    await ownerCtx.close()
  }
})

test('Header-SSO logout renders proxy-managed notice and removing upstream header returns 401 @S-398.15', async ({ page, context, request }) => {
  await controlPost(request, '/proxy', {
    enabled: true,
    user: 'proxy-alice-ext',
    email: 'proxy-alice@corp.test',
    upstreamLogoutUrl: null,
  })

  try {
    await page.goto(`${PROXY_URL}/`)
    await expect(page).not.toHaveURL(/\/login/, { timeout: 15_000 })

    // Trigger Studio logout via the real Profile menu -> Logout.
    const logoutResPromise = page.waitForResponse(
      (res) => res.url().includes('/api/auth/logout') && res.request().method() === 'POST',
    )

    const profileTrigger = page.locator('button[aria-label^="Profile menu:"]').first()
    await expect(profileTrigger).toBeVisible({ timeout: 10_000 })
    await profileTrigger.click()
    const logoutItem = page.getByRole('menuitem', { name: /Sign out|Logout/i }).or(page.getByText(/^(Sign out|Logout)$/)).first()
    await expect(logoutItem).toBeVisible({ timeout: 5_000 })
    await logoutItem.click()

    const logoutRes = await logoutResPromise
    expect(logoutRes.status()).toBe(200)
    await expect(page).toHaveURL(/\/login\?logout=proxy-managed$/, { timeout: 10_000 })
    await expect(page.getByTestId('proxy-logout-notice')).toBeVisible()
    await expect(page.getByText('Session managed by upstream authentication proxy')).toBeVisible()

    // Ensure Studio does NOT silently auto-redirect back to '/' while displaying the notice,
    // and that ?logout=proxy-managed and the notice survive a full page reload.
    await page.waitForTimeout(400)
    await expect(page).toHaveURL(/\/login\?logout=proxy-managed$/)
    await page.reload()
    await expect(page).toHaveURL(/\/login\?logout=proxy-managed$/, { timeout: 10_000 })
    await expect(page.getByTestId('proxy-logout-notice')).toBeVisible()
    await expect(page.getByText('Session managed by upstream authentication proxy')).toBeVisible()

    // Now remove the upstream proxy identity header -> protected requests immediately return 401.
    await controlPost(request, '/proxy', { enabled: false })
    await context.clearCookies()
    const afterRemoval = await request.get(`${PROXY_LOOPBACK_URL}/api/auth/me`, {
      headers: { Host: PROXY_HOST },
    })
    expect(afterRemoval.status()).toBe(401)
  } finally {
    await controlPost(request, '/proxy', {
      enabled: true,
      user: 'proxy-alice-ext',
      email: 'proxy-alice@corp.test',
      upstreamLogoutUrl: null,
    })
  }
})

test('Unverified or disabled email linking via partner-oidc is refused without mutating identities @S-399.3', async ({ page, context, request }) => {
  const attempts = [
    { email: VICTIM_EMAIL, externalId: 'ext-999', emailVerified: 'false' },
    { email: VICTIM_EMAIL, externalId: 'ext-998', emailVerified: 'true' },
    { email: OWNER_EMAIL, externalId: 'ext-owner-attack', emailVerified: 'true' },
  ]

  for (const attempt of attempts) {
    await context.clearCookies()
    await page.goto(`${GATEWAY_URL}/login`)
    const link = page.getByRole('link', { name: /continue with partner oidc/i })
    await expect(link).toBeVisible()
    await link.click()

    await page.waitForSelector('#partner-login')
    await page.fill('#partner-email', attempt.email)
    await page.fill('#partner-external-id', attempt.externalId)
    await page.fill('#partner-verified', attempt.emailVerified)
    await page.click('#partner-submit')

    await expect(page).toHaveURL(/\/login\?error=oauth/, { timeout: 15_000 })
    const cookies = await cookieMap(context)
    expect(cookies['kb_access']).toBeFalsy()
  }

  const victimIds = await controlGet<{ identities: unknown[] }>(request, '/identities?userId=usr-victim')
  const ownerIds = await controlGet<{ identities: unknown[] }>(request, '/identities?userId=usr-owner')
  expect(victimIds.identities).toHaveLength(0)
  expect(ownerIds.identities).toHaveLength(0)
})

test('IdP group mapping syncs project-admin on login and removes only M1 on empty groups @S-399.5', async ({ browser, request }) => {
  const ownerCtx = await browser.newContext({ ignoreHTTPSErrors: true })
  const ssoCtx = await browser.newContext({ ignoreHTTPSErrors: true })
  try {
    const ownerPage = await ownerCtx.newPage()
    await loginEmailPassword(ownerPage, OWNER_EMAIL, OWNER_PASSWORD)
    const ownerCookies = await cookieMap(ownerCtx)

    // Create IdP group mapping M1: (corp-oidc namespace, payments-leads) -> (project-alpha, project-admin).
    const meta = await controlGet<{ users: { ssoAlice: string }; ssoNamespaceId?: string }>(request, '/meta')
    const createRes = await browserFetchJson<{ mapping?: { mappingId?: string }; mappingId?: string }>(
      ownerPage,
      '/api/auth/idp-mappings',
      {
        method: 'POST',
        headers: {
          'X-CSRF-Token': ownerCookies['kb_csrf'] ?? '',
        },
        body: {
          providerId: 'corp-oidc',
          externalGroupId: 'payments-leads',
          scopeType: 'project',
          projectId: PROJECT_ALPHA_ID,
          roleId: 'project-admin',
        },
      },
    )
    expect(createRes.status).toBe(201)
    const createdBody = unwrapGatewaySuccess<{ mapping?: { mappingId?: string }; mappingId?: string }>(
      createRes.body,
    )
    const mappingId = createdBody.mapping?.mappingId ?? createdBody.mappingId
    expect(mappingId).toBeTruthy()
    expect(SSO_NAMESPACE_ID || meta.users.ssoAlice).toBeTruthy()

    // First SSO login asserting groups: ["payments-leads"].
    const ssoPage = await ssoCtx.newPage()
    await ssoPage.goto(`${GATEWAY_URL}/login`)
    await ssoPage.getByRole('link', { name: /continue with corporate oidc/i }).click()
    await ssoPage.waitForSelector('#idp-login')
    await ssoPage.fill('#idp-email', 'sso-alice@corp.test')
    await ssoPage.fill('#idp-external-id', 'sso-alice-ext')
    await ssoPage.fill('#idp-verified', 'true')
    await ssoPage.fill('#idp-groups', 'payments-leads')
    await ssoPage.click('#idp-submit')
    await expect(ssoPage).not.toHaveURL(/\/login/, { timeout: 15_000 })

    // Verify IdP-synced role AND manual release-duty role coexist on project-alpha.
    const bindingsAfterFirst = await controlGet<{
      bindings: Array<{ roleId: string; originType: string; originRef: string; projectId?: string }>
    }>(request, `/role-bindings?userId=usr-sso-alice&projectId=${encodeURIComponent(PROJECT_ALPHA_ID)}`)
    expect(
      bindingsAfterFirst.bindings.some(
        (b) => b.roleId === 'project-admin' && b.originType === 'idp-sync' && b.originRef === mappingId,
      ),
    ).toBe(true)
    expect(
      bindingsAfterFirst.bindings.some(
        (b) => b.roleId.includes('release-duty') && b.originType === 'manual',
      ),
    ).toBe(true)

    // Verify Studio Project Access UI displays the live IdP-synced tag for sso-alice.
    await ownerPage.goto(`${GATEWAY_URL}/projects/${encodeURIComponent(PROJECT_ALPHA_ID)}/access`)
    await expect(ownerPage.getByText(/IdP:\s*project-admin/i)).toBeVisible({ timeout: 10_000 })

    // Second SSO login with authoritative empty groups: [].
    await ssoCtx.clearCookies()
    await ssoPage.goto(`${GATEWAY_URL}/login`)
    await ssoPage.getByRole('link', { name: /continue with corporate oidc/i }).click()
    await ssoPage.waitForSelector('#idp-login')
    await ssoPage.fill('#idp-email', 'sso-alice@corp.test')
    await ssoPage.fill('#idp-external-id', 'sso-alice-ext')
    await ssoPage.fill('#idp-verified', 'true')
    await ssoPage.fill('#idp-groups', '')
    await ssoPage.click('#idp-submit')
    await expect(ssoPage).not.toHaveURL(/\/login/, { timeout: 15_000 })

    // Only the originRef=mappingId binding is removed; manual release-duty remains intact.
    const bindingsAfterSecond = await controlGet<{
      bindings: Array<{ roleId: string; originType: string; originRef: string }>
    }>(request, `/role-bindings?userId=usr-sso-alice&projectId=${encodeURIComponent(PROJECT_ALPHA_ID)}`)
    expect(
      bindingsAfterSecond.bindings.some((b) => b.originType === 'idp-sync' && b.originRef === mappingId),
    ).toBe(false)
    expect(
      bindingsAfterSecond.bindings.some(
        (b) => b.roleId.includes('release-duty') && b.originType === 'manual',
      ),
    ).toBe(true)

    // Clean up mapping.
    await browserFetchJson(
      ownerPage,
      `/api/auth/idp-mappings/${encodeURIComponent(String(mappingId))}`,
      {
        method: 'DELETE',
        headers: {
          'X-CSRF-Token': ownerCookies['kb_csrf'] ?? '',
        },
      },
    )
  } finally {
    await ownerCtx.close()
    await ssoCtx.close()
  }
})

test('Studio /recover consumes one-time 256-bit code, unlinks file, and loads /admin/users @S-400.6', async ({ page, context, request }) => {
  const issued = await controlPost<{ recoveryFilePath: string; ownerUserId: string }>(
    request,
    '/recover/issue',
    { ssoOffline: true },
  )

  try {
    expect(existsSync(issued.recoveryFilePath)).toBe(true)
    const fileMode = statSync(issued.recoveryFilePath).mode & 0o777
    expect(fileMode).toBe(0o600)
    const rawCode = readFileSync(issued.recoveryFilePath, 'utf8').trim()
    expect(rawCode.length).toBeGreaterThanOrEqual(32)

    await context.clearCookies()
    // Visit /recover with an accidental query string to prove INV-08 URL scrubbing.
    await page.goto(`${GATEWAY_URL}/recover?code=must-be-scrubbed#frag`)
    await expect(page).toHaveURL(`${GATEWAY_URL}/recover`, { timeout: 10_000 })
    await expect(page.locator('#recovery-code')).toBeVisible()

    const recoverResPromise = page.waitForResponse(
      (res) => res.url().includes('/api/auth/recover') && res.request().method() === 'POST',
    )

    await page.fill('#recovery-code', rawCode)
    await page.click('button[type="submit"]')

    const recoverRes = await recoverResPromise
    expect(recoverRes.status()).toBe(200)

    await expect(page).toHaveURL(/\/admin\/users/, { timeout: 15_000 })
    expect(existsSync(issued.recoveryFilePath)).toBe(false)

    const cookies = await cookieMap(context)
    expect(cookies['kb_access']).toBeTruthy()
    expect(cookies['kb_csrf']).toBeTruthy()

    const meRes = await browserFetchJson<unknown>(page, '/api/auth/me')
    expect(meRes.status).toBe(200)
    const me = unwrapGatewaySuccess<{ userId: string }>(meRes.body)
    expect(me.userId).toBe(issued.ownerUserId)
  } finally {
    await controlPost(request, '/sso-offline', { offline: false })
  }
})
