/**
 * Cross-site OIDC GET and SAML HTTPS form POST E2E (ADR-0063 §1.3).
 *
 * Uses Chromium `--host-resolver-rules` mapping genuinely distinct registrable
 * domains (`idp.example.test` -> `acme.kblabs.test`, plus `other.kblabs.test`)
 * over real HTTPS with `ignoreHTTPSErrors: true` so `SameSite=None; Secure`
 * cookies (`kb_auth_tx_post`) are exercised under real browser enforcement.
 * ZERO route mocking.
 */

import { test, expect, type APIRequestContext } from '@playwright/test'
import { unwrapGatewaySuccess } from '@kb-labs/e2e-shared/auth.js'

const GATEWAY_URL = process.env.ADR0062_GATEWAY_URL ?? 'https://acme.kblabs.test'
const GW_HTTPS_PORT = process.env.ADR0062_GW_HTTPS_PORT ?? '4443'
const IDP_HTTPS_PORT = process.env.ADR0062_IDP_HTTPS_PORT ?? '9443'
const GW_LOOPBACK_URL = `https://127.0.0.1:${GW_HTTPS_PORT}`
const IDP_LOOPBACK_URL = `https://127.0.0.1:${IDP_HTTPS_PORT}`
const ACME_HOST = 'acme.kblabs.test'
const OTHER_HOST = 'other.kblabs.test'

function parseSetCookieValue(headers: Record<string, string>, name: string): string | undefined {
  const raw = headers['set-cookie'] ?? ''
  const re = new RegExp(`(?:^|\\n|,\\s*)${name}=([^;]+)`)
  return raw.match(re)?.[1]
}

async function startTx(
  request: APIRequestContext,
  host: string,
  providerId: string,
): Promise<{ txId: string; cookieName: string; cookieValue: string }> {
  const res = await request.get(`${GW_LOOPBACK_URL}/api/auth/oauth/${providerId}/start`, {
    maxRedirects: 0,
    headers: { Host: host },
  })
  expect(res.status()).toBe(302)
  const location = res.headers()['location'] ?? ''
  const locUrl = new URL(location)
  const txId = locUrl.searchParams.get('RelayState') ?? locUrl.searchParams.get('state') ?? ''
  expect(txId).toBeTruthy()
  const setCookie = res.headers()['set-cookie'] ?? ''
  const cookieName = setCookie.includes('kb_auth_tx_post=') ? 'kb_auth_tx_post' : 'kb_auth_tx'
  const cookieValue = parseSetCookieValue(res.headers(), cookieName) ?? ''
  expect(cookieValue).toBeTruthy()
  return { txId, cookieName, cookieValue }
}

async function issueSaml(
  request: APIRequestContext,
  overrides: Record<string, unknown>,
): Promise<{ samlResponse: string; assertionId: string }> {
  const res = await request.post(`${IDP_LOOPBACK_URL}/__idp/issue-saml`, {
    headers: { Host: 'idp.example.test' },
    data: overrides,
  })
  expect(res.ok()).toBeTruthy()
  return (await res.json()) as { samlResponse: string; assertionId: string }
}

test('OIDC GET cross-site redirect round-trip preserves returnTo and sets Strict cookies @S-398.3', async ({ page, context }) => {
  await context.clearCookies()
  await page.goto(`${GATEWAY_URL}/login?returnTo=${encodeURIComponent('/projects')}`)

  const link = page.getByRole('link', { name: /continue with corporate oidc/i })
  await expect(link).toBeVisible()
  await expect(link).toHaveAttribute('href', /\/api\/auth\/oauth\/corp-oidc\/start\?returnTo=%2Fprojects/)
  await link.click()

  // Genuinely cross-site IdP origin.
  await expect(page).toHaveURL(/https:\/\/idp\.example\.test\/oidc\/authorize/)
  const txCookies = await context.cookies()
  const getTxCookie = txCookies.find((c) => c.name === 'kb_auth_tx')
  expect(getTxCookie?.httpOnly).toBe(true)
  expect(getTxCookie?.sameSite).toBe('Lax')
  expect(getTxCookie?.path).toBe('/api/auth/oauth')

  await page.fill('#idp-email', 'sso-alice@corp.test')
  await page.click('#idp-submit')

  await expect(page).toHaveURL(`${GATEWAY_URL}/projects`, { timeout: 15_000 })

  const cookies = await context.cookies()
  const access = cookies.find((c) => c.name === 'kb_access')
  expect(access?.httpOnly).toBe(true)
  expect(access?.secure).toBe(true)
  expect(access?.sameSite).toBe('Strict')

  const meRes = await page.evaluate(async () => {
    const res = await fetch('/api/auth/me', { credentials: 'include' })
    return { status: res.status, body: await res.json().catch(() => null) }
  })
  expect(meRes.status).toBe(200)
  const me = unwrapGatewaySuccess<{ userId: string }>(meRes.body)
  expect(me.userId).toBe('usr-sso-alice')
})

test('Cross-site HTTPS form POST SAML callback correlates kb_auth_tx_post and authenticates @S-398.7', async ({ page, context }) => {
  await context.clearCookies()
  await page.goto(`${GATEWAY_URL}/login?returnTo=${encodeURIComponent('/projects')}`)

  const samlLink = page.getByRole('link', { name: /continue with corporate saml/i })
  await expect(samlLink).toBeVisible()
  await samlLink.click()

  // On genuinely cross-site https://idp.example.test/saml/sso.
  await expect(page).toHaveURL(/https:\/\/idp\.example\.test\/saml\/sso/)

  // Verify kb_auth_tx_post carries Path=/api/auth/oauth; HttpOnly; Secure; SameSite=None.
  const cookiesAtIdp = await context.cookies(`${GATEWAY_URL}/api/auth/oauth/corp-sso/callback`)
  const postTxCookie = cookiesAtIdp.find((c) => c.name === 'kb_auth_tx_post')
  expect(postTxCookie, 'kb_auth_tx_post cookie must exist').toBeTruthy()
  expect(postTxCookie?.path).toBe('/api/auth/oauth')
  expect(postTxCookie?.httpOnly).toBe(true)
  expect(postTxCookie?.secure).toBe(true)
  expect(postTxCookie?.sameSite).toBe('None')

  // Submit the real cross-site HTML form POST to https://acme.kblabs.test/api/auth/oauth/corp-sso/callback.
  await page.click('#idp-saml-submit')
  await expect(page).toHaveURL(`${GATEWAY_URL}/projects`, { timeout: 15_000 })

  const afterCookies = await context.cookies()
  const access = afterCookies.find((c) => c.name === 'kb_access')
  expect(access?.httpOnly).toBe(true)
  expect(access?.secure).toBe(true)
  expect(access?.sameSite).toBe('Strict')

  const apiChecks = await page.evaluate(async () => {
    const [meR, projR] = await Promise.all([
      fetch('/api/auth/me', { credentials: 'include' }),
      fetch('/api/v1/projects', { credentials: 'include' }),
    ])
    return {
      meStatus: meR.status,
      meBody: await meR.json().catch(() => null),
      projStatus: projR.status,
    }
  })
  expect(apiChecks.meStatus).toBe(200)
  const me = unwrapGatewaySuccess<{ userId: string }>(apiChecks.meBody)
  expect(me.userId).toBe('usr-sso-alice')
  expect(apiChecks.projStatus).toBe(200)
})

test('SAML POST security guards reject missing cookie, provider mismatch, cross-tenant host, method mismatch, and replay @S-398.8', async ({ request }) => {
  // (a) Missing browser-binding cookie (explicit Cookie: '' overrides Playwright request jar)
  {
    const tx = await startTx(request, ACME_HOST, 'corp-sso')
    const { samlResponse } = await issueSaml(request, { inResponseTo: tx.txId })
    const res = await request.post(`${GW_LOOPBACK_URL}/api/auth/oauth/corp-sso/callback`, {
      maxRedirects: 0,
      headers: { Host: ACME_HOST, Cookie: '' },
      form: { RelayState: tx.txId, SAMLResponse: samlResponse },
    })
    expect(res.status()).toBe(302)
    expect(res.headers()['location']).toContain('/login?error=oauth')
    expect(res.headers()['set-cookie'] ?? '').not.toContain('kb_access=')
  }

  // (b) Provider ID mismatch (corp-sso tx posted to partner-oidc callback)
  {
    const tx = await startTx(request, ACME_HOST, 'corp-sso')
    const { samlResponse } = await issueSaml(request, { inResponseTo: tx.txId })
    const res = await request.post(`${GW_LOOPBACK_URL}/api/auth/oauth/partner-oidc/callback`, {
      maxRedirects: 0,
      headers: { Host: ACME_HOST, Cookie: `${tx.cookieName}=${tx.cookieValue}` },
      form: { RelayState: tx.txId, SAMLResponse: samlResponse },
    })
    expect(res.status()).toBe(302)
    expect(res.headers()['location']).toContain('/login?error=oauth')
    expect(res.headers()['set-cookie'] ?? '').not.toContain('kb_access=')
  }

  // (c) Cross-tenant Host mismatch (tx started on acme, posted to other.kblabs.test)
  {
    const tx = await startTx(request, ACME_HOST, 'corp-sso')
    const { samlResponse } = await issueSaml(request, { inResponseTo: tx.txId })
    const res = await request.post(`${GW_LOOPBACK_URL}/api/auth/oauth/corp-sso/callback`, {
      maxRedirects: 0,
      headers: { Host: OTHER_HOST, Cookie: `${tx.cookieName}=${tx.cookieValue}` },
      form: { RelayState: tx.txId, SAMLResponse: samlResponse },
    })
    expect(res.status()).toBe(302)
    expect(res.headers()['location']).toContain('/login?error=oauth')
    expect(res.headers()['set-cookie'] ?? '').not.toContain('kb_access=')
  }

  // (d) POST to a GET-bound transaction (corp-oidc)
  {
    const tx = await startTx(request, ACME_HOST, 'corp-oidc')
    const { samlResponse } = await issueSaml(request, { inResponseTo: tx.txId })
    const res = await request.post(`${GW_LOOPBACK_URL}/api/auth/oauth/corp-oidc/callback`, {
      maxRedirects: 0,
      headers: { Host: ACME_HOST, Cookie: `${tx.cookieName}=${tx.cookieValue}` },
      form: { RelayState: tx.txId, SAMLResponse: samlResponse },
    })
    expect(res.status()).toBe(302)
    expect(res.headers()['location']).toContain('/login?error=oauth')
    expect(res.headers()['set-cookie'] ?? '').not.toContain('kb_access=')
  }

  // (e) Replayed txId after a successful first consumption
  {
    const tx = await startTx(request, ACME_HOST, 'corp-sso')
    const { samlResponse } = await issueSaml(request, { inResponseTo: tx.txId })
    const first = await request.post(`${GW_LOOPBACK_URL}/api/auth/oauth/corp-sso/callback`, {
      maxRedirects: 0,
      headers: { Host: ACME_HOST, Cookie: `${tx.cookieName}=${tx.cookieValue}` },
      form: { RelayState: tx.txId, SAMLResponse: samlResponse },
    })
    expect(first.status()).toBe(302)
    expect(first.headers()['set-cookie'] ?? '').toContain('kb_access=')

    const replay = await request.post(`${GW_LOOPBACK_URL}/api/auth/oauth/corp-sso/callback`, {
      maxRedirects: 0,
      headers: { Host: ACME_HOST, Cookie: `${tx.cookieName}=${tx.cookieValue}` },
      form: { RelayState: tx.txId, SAMLResponse: samlResponse },
    })
    expect(replay.status()).toBe(302)
    expect(replay.headers()['location']).toContain('/login?error=oauth')
    expect(replay.headers()['set-cookie'] ?? '').not.toContain('kb_access=')
  }
})

test('SAML POST rejects invalid signature, expired, wrong audience, wrong InResponseTo, >64 KiB body (413), and AssertionID replay @S-398.9', async ({ request }) => {
  const cases: Array<{ label: string; override: Record<string, unknown> }> = [
    { label: 'invalid signature', override: { tamperSignature: true } },
    { label: 'expired timestamp', override: { expiresAt: Date.now() - 60_000 } },
    { label: 'wrong audience', override: { audience: 'https://wrong-sp.example.test' } },
    { label: 'mismatched InResponseTo', override: { inResponseTo: 'wrong-tx-id' } },
  ]

  for (const c of cases) {
    const tx = await startTx(request, ACME_HOST, 'corp-sso')
    const { samlResponse } = await issueSaml(request, {
      relayState: tx.txId,
      ...c.override,
    })
    const res = await request.post(`${GW_LOOPBACK_URL}/api/auth/oauth/corp-sso/callback`, {
      maxRedirects: 0,
      headers: { Host: ACME_HOST, Cookie: `${tx.cookieName}=${tx.cookieValue}` },
      form: { RelayState: tx.txId, SAMLResponse: samlResponse },
    })
    expect(res.status(), c.label).toBe(302)
    expect(res.headers()['location'], c.label).toContain('/login?error=oauth')
    expect(res.headers()['set-cookie'] ?? '', c.label).not.toContain('kb_access=')
  }

  // Oversized form body (> 64 KiB) -> HTTP 413.
  {
    const tx = await startTx(request, ACME_HOST, 'corp-sso')
    const oversizedPayload = `RelayState=${encodeURIComponent(tx.txId)}&SAMLResponse=${'A'.repeat(70_000)}`
    const res = await request.post(`${GW_LOOPBACK_URL}/api/auth/oauth/corp-sso/callback`, {
      maxRedirects: 0,
      headers: {
        Host: ACME_HOST,
        Cookie: `${tx.cookieName}=${tx.cookieValue}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      data: oversizedPayload,
    })
    expect(res.status()).toBe(413)
    expect(res.headers()['set-cookie'] ?? '').not.toContain('kb_access=')
  }

  // Replayed AssertionID across two distinct valid transactions -> rejected.
  {
    const sharedAssertionId = `asrt-replay-${Date.now()}`
    const tx1 = await startTx(request, ACME_HOST, 'corp-sso')
    const saml1 = await issueSaml(request, {
      assertionId: sharedAssertionId,
      inResponseTo: tx1.txId,
    })
    const ok = await request.post(`${GW_LOOPBACK_URL}/api/auth/oauth/corp-sso/callback`, {
      maxRedirects: 0,
      headers: { Host: ACME_HOST, Cookie: `${tx1.cookieName}=${tx1.cookieValue}` },
      form: { RelayState: tx1.txId, SAMLResponse: saml1.samlResponse },
    })
    expect(ok.status()).toBe(302)
    expect(ok.headers()['set-cookie'] ?? '').toContain('kb_access=')

    const tx2 = await startTx(request, ACME_HOST, 'corp-sso')
    const saml2 = await issueSaml(request, {
      assertionId: sharedAssertionId,
      inResponseTo: tx2.txId,
    })
    const replayed = await request.post(`${GW_LOOPBACK_URL}/api/auth/oauth/corp-sso/callback`, {
      maxRedirects: 0,
      headers: { Host: ACME_HOST, Cookie: `${tx2.cookieName}=${tx2.cookieValue}` },
      form: { RelayState: tx2.txId, SAMLResponse: saml2.samlResponse },
    })
    expect(replayed.status()).toBe(302)
    expect(replayed.headers()['location']).toContain('/login?error=oauth')
    expect(replayed.headers()['set-cookie'] ?? '').not.toContain('kb_access=')
  }
})
