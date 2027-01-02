/**
 * OAuth/OIDC redirect-login E2E (ADR-0020, Step 6 + identity-provider v2).
 *
 * Exercises the *real* authorization-code round-trip against a spec-compliant
 * upstream IdP (idp-stub): studio login → gateway /start (302) → IdP login form
 * → IdP 302 to callback with code+state → gateway verifies the ID token, sets
 * session cookies, 302 to '/'. Plus the security guards on /callback.
 *
 * Runs only in the dedicated OAuth docker stack (docker-compose.oauth-ci.yml)
 * via playwright.oauth.config.ts. Requires a TLS origin (kb-cloud.kblabs.ru)
 * and the IdP reachable at idp-stub:9443 — both mapped to 127.0.0.1 by the
 * config's host-resolver-rules.
 */

import { test, expect } from '@playwright/test'
import { unwrapGatewaySuccess } from '@kb-labs/e2e-shared/auth.js'
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  loginAs,
  waitForDashboard,
  waitForCookies,
  cookieMap,
} from '../fixtures/auth.js'

// Under ADR-0063, verified-email OIDC auto-linking is intentionally refused for
// bootstrap Owner accounts. Create and activate a dedicated non-owner member in
// beforeAll so the happy-path OIDC round-trip exercises real verified linking.
const OIDC_EMAIL = `oidc-member-${Date.now()}@kb-cloud.test`
const STUDIO_HTTPS = process.env.OAUTH_STUDIO_URL ?? 'https://kb-cloud.kblabs.ru'

test.describe('OAuth/OIDC redirect login', () => {
  test.beforeAll(async ({ browser }) => {
    const adminCtx = await browser.newContext({
      baseURL: STUDIO_HTTPS,
      ignoreHTTPSErrors: true,
    })
    let memberCtx: Awaited<ReturnType<typeof browser.newContext>> | undefined
    try {
      const adminPage = await adminCtx.newPage()
      await loginAs(adminPage, ADMIN_EMAIL, ADMIN_PASSWORD)
      await waitForDashboard(adminPage, 15_000)
      await waitForCookies(adminCtx, ['kb_access', 'kb_csrf'], 10_000)
      const adminCookies = await cookieMap(adminCtx)
      const csrf = adminCookies['kb_csrf'] ?? ''

      const inviteRes = await adminPage.request.post('/api/auth/invites', {
        data: { email: OIDC_EMAIL, role: 'member', authMode: 'password' },
        headers: {
          'Sec-Fetch-Site': 'same-origin',
          'X-CSRF-Token': csrf,
          'Content-Type': 'application/json',
        },
      })
      expect(inviteRes.ok(), `invite failed: ${inviteRes.status()} ${await inviteRes.text()}`).toBe(true)
      const inviteBody = unwrapGatewaySuccess<{ activationUrl: string }>(await inviteRes.json())
      const parsed = new URL(inviteBody.activationUrl)
      const token =
        parsed.searchParams.get('token') ||
        parsed.pathname.split('/').filter(Boolean).at(-1) ||
        ''
      expect(token, 'invite activation token must be present').toBeTruthy()

      memberCtx = await browser.newContext({
        baseURL: STUDIO_HTTPS,
        ignoreHTTPSErrors: true,
      })
      const memberPage = await memberCtx.newPage()
      await memberPage.goto(`/activate/${token}`)
      await memberPage.waitForSelector('input[id="activate-password"]')
      await memberPage.fill('input[id="activate-password"]', 'OidcMemberPass123!')
      await memberPage.fill('input[id="activate-confirm"]', 'OidcMemberPass123!')
      await memberPage.click('button[type="submit"]')
      await waitForDashboard(memberPage, 15_000)
    } finally {
      await memberCtx?.close()
      await adminCtx.close()
    }
  })

  test('shows a "Continue with corp" button discovered from /auth/providers', async ({ page }) => {
    await page.goto('/login')
    const link = page.getByRole('link', { name: /continue with corp/i })
    await expect(link).toBeVisible()
    await expect(link).toHaveAttribute('href', '/api/auth/oauth/corp/start')
  })

  test('completes the full authorization-code flow and lands authenticated', async ({ page, context }) => {
    await page.goto('/login')

    // Click "Continue with corp" → gateway 302 → IdP authorize → IdP login form.
    await page.getByRole('link', { name: /continue with corp/i }).click()

    // We are now on the IdP origin (idp-stub:9443). Fill its login form.
    await page.waitForSelector('#idp-login')
    await page.fill('#idp-email', OIDC_EMAIL)
    await page.click('#idp-submit')

    // IdP 302 → gateway /callback → session cookies → 302 to '/'.
    await waitForDashboard(page, 20_000)
    await waitForCookies(context, ['kb_access', 'kb_refresh', 'kb_csrf'], 10_000)

    const cookies = await cookieMap(context)
    expect(cookies['kb_access']).toBeTruthy()
    expect(cookies['kb_refresh']).toBeTruthy()
    expect(cookies['kb_csrf']).toBeTruthy()

    // /api/auth/me confirms the session resolves to the mapped user.
    const me = await page.request.get('/api/auth/me')
    expect(me.ok()).toBeTruthy()
    const body = unwrapGatewaySuccess<{ email?: string }>(await me.json())
    expect(body.email?.toLowerCase()).toBe(OIDC_EMAIL.toLowerCase())
  })

  test('session cookies set on the callback carry the Secure + HttpOnly attributes', async ({ page, context }) => {
    await page.goto('/login')
    await page.getByRole('link', { name: /continue with corp/i }).click()
    await page.waitForSelector('#idp-login')
    await page.fill('#idp-email', OIDC_EMAIL)
    await page.click('#idp-submit')
    await waitForDashboard(page, 20_000)
    await waitForCookies(context, ['kb_access', 'kb_refresh'], 10_000)

    const cookies = await context.cookies()
    const access = cookies.find((c) => c.name === 'kb_access')
    const refresh = cookies.find((c) => c.name === 'kb_refresh')
    expect(access?.secure).toBe(true)
    expect(access?.httpOnly).toBe(true)
    expect(refresh?.secure).toBe(true)
    expect(refresh?.httpOnly).toBe(true)
  })

  // ── Security guards on /callback (route-level, no IdP round-trip) ────────────

  test('unknown / non-redirect provider on /start → 400', async ({ request }) => {
    // email-password is a password provider, not redirect → not startable.
    const res = await request.get('/api/auth/oauth/email-password/start', {
      maxRedirects: 0,
    })
    expect(res.status()).toBe(400)
  })

  test('callback with no matching state cookie → bounced to /login?error', async ({ request }) => {
    // A forged callback (random state, no Lax state cookie bound to it) must
    // never set a session — it redirects back to the login page with an error.
    const res = await request.get(
      '/api/auth/oauth/corp/callback?state=forged-state&code=forged-code',
      { maxRedirects: 0 },
    )
    expect(res.status()).toBe(302)
    const location = res.headers()['location'] ?? ''
    expect(location).toContain('/login')
    expect(location).toContain('error')
    // And crucially: no session cookie was issued.
    const setCookie = res.headers()['set-cookie'] ?? ''
    expect(setCookie).not.toContain('kb_access')
  })
})
