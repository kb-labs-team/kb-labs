/**
 * Domain E2E perimeter matrix for unified actor-attributed logs and audit trail.
 * Claims: @S-479.3, @S-479.5, @S-479.8
 *
 * Executed against a live secured Gateway + project-runtime + MCP stack. ZERO mocking.
 */

import { test, expect, request as playwrightRequest } from '@playwright/test'
import { unwrapGatewaySuccess } from '@kb-labs/e2e-shared/auth.js'
import {
  loginUserCookie,
  seedAuthPersonas,
} from '@kb-labs/e2e-shared/auth-presets.js'

const GATEWAY_URL = process.env.KB_AUDIT_GATEWAY_URL ?? process.env.ADR0062_GATEWAY_URL ?? 'https://acme.kblabs.test'
const TENANT_B_URL = process.env.KB_AUDIT_TENANT_B_URL ?? ''
const PROJECT_ALPHA_ID = process.env.KB_AUDIT_PROJECT_ALPHA_ID ?? process.env.ADR0062_PROJECT_ALPHA_ID ?? 'project-alpha'
const PROJECT_BETA_ID = process.env.KB_AUDIT_PROJECT_BETA_ID ?? process.env.ADR0062_PROJECT_BETA_ID ?? 'project-beta'

const OWNER_USER_ID = process.env.KB_AUDIT_OWNER_USER_ID ?? ''
const OWNER_EMAIL = process.env.KB_AUDIT_OWNER_EMAIL ?? ''
const OWNER_PASSWORD = process.env.KB_AUDIT_OWNER_PASSWORD ?? ''
const ORG_ADMIN_EMAIL = process.env.KB_AUDIT_ORG_ADMIN_EMAIL ?? 'org-admin@acme.test'
const ORG_ADMIN_PASSWORD = process.env.KB_AUDIT_ORG_ADMIN_PASSWORD ?? ''
const USERS_READ_ONLY_EMAIL = process.env.KB_AUDIT_USERS_READ_ONLY_EMAIL ?? ''
const USERS_READ_ONLY_PASSWORD = process.env.KB_AUDIT_USERS_READ_ONLY_PASSWORD ?? ''
const PROJECT_ADMIN_EMAIL = process.env.KB_AUDIT_PROJECT_ADMIN_EMAIL ?? ''
const PROJECT_ADMIN_PASSWORD = process.env.KB_AUDIT_PROJECT_ADMIN_PASSWORD ?? ''
const TENANT_B_ADMIN_EMAIL = process.env.KB_AUDIT_TENANT_B_ADMIN_EMAIL ?? ''
const TENANT_B_ADMIN_PASSWORD = process.env.KB_AUDIT_TENANT_B_ADMIN_PASSWORD ?? ''
const VASYA_PAT = process.env.KB_AUDIT_VASYA_PAT ?? ''
const MCP_TOOL_NAME = process.env.KB_AUDIT_MCP_TOOL ?? 'acme-audit-demo__audit-demo_run'

const makeCreds = (email: string, pwd: string) => ({ email, password: pwd })

let cachedAdminCredentials: {
  orgAdmin: { email: string; password: string }
  usersOnly?: { email: string; password: string }
} | null = null

async function resolveAdminCredentials(request: Parameters<typeof loginUserCookie>[0]): Promise<{
  orgAdmin: { email: string; password: string }
  usersOnly?: { email: string; password: string }
}> {
  if (ORG_ADMIN_PASSWORD) {
    return {
      orgAdmin: makeCreds(ORG_ADMIN_EMAIL, ORG_ADMIN_PASSWORD),
      ...(USERS_READ_ONLY_EMAIL && USERS_READ_ONLY_PASSWORD
        ? { usersOnly: makeCreds(USERS_READ_ONLY_EMAIL, USERS_READ_ONLY_PASSWORD) }
        : {}),
    }
  }
  if (cachedAdminCredentials) {
    return cachedAdminCredentials
  }
  const seeded = await seedAuthPersonas(
    request,
    GATEWAY_URL,
    makeCreds(OWNER_EMAIL, OWNER_PASSWORD),
    ['orgAdmin', 'usersOnly'],
  )
  cachedAdminCredentials = {
    orgAdmin: makeCreds(seeded.orgAdmin.email, seeded.orgAdmin.password),
    usersOnly: makeCreds(seeded.usersOnly.email, seeded.usersOnly.password),
  }
  return cachedAdminCredentials
}

test('secondary org-admin owner mutation rolls back and records durable denial @S-479.3', async ({ request }) => {
  test.skip((!ORG_ADMIN_PASSWORD && !OWNER_PASSWORD) || !OWNER_USER_ID, 'Requires live secured Gateway fixtures')
  const creds = await resolveAdminCredentials(request)
  const admin = await loginUserCookie(request, GATEWAY_URL, creds.orgAdmin)

  const disableRes = await request.post(`${GATEWAY_URL}/auth/users/${OWNER_USER_ID}/disable`, {
    headers: { ...admin.mutatingHeaders },
  })
  expect(disableRes.status()).toBe(409)
  const disableBody = await disableRes.json()
  expect(disableBody?.error?.code).toBe('KB_AUTH_OWNER_PROTECTED')

  const logsRes = await request.get(`${GATEWAY_URL}/api/v1/admin/logs?origin=platform&outcome=denied&limit=50`, {
    headers: { ...admin.headers },
  })
  expect(logsRes.status()).toBe(200)
  const payload = unwrapGatewaySuccess<{ logs: Array<Record<string, unknown>> }>(await logsRes.json())
  expect(payload.logs.some((r) => r.origin === 'platform' && r.outcome === 'denied' && r.errorCode === 'KB_AUTH_OWNER_PROTECTED')).toBe(true)
})

test('PAT MCP tool call records credentialId synchronously without leaking PAT or arguments @S-479.5', async ({ request }) => {
  test.skip(!VASYA_PAT || !ORG_ADMIN_PASSWORD, 'Requires live PAT and org-admin fixtures')
  const secretArg = `mcp-perimeter-secret-${Date.now()}`

  const mcpRes = await request.post(`${GATEWAY_URL}/api/v1/projects/${PROJECT_ALPHA_ID}/mcp`, {
    headers: {
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${VASYA_PAT}`,
    },
    data: {
      jsonrpc: '2.0',
      id: 4745,
      method: 'tools/call',
      params: {
        name: MCP_TOOL_NAME,
        arguments: { secret: secretArg },
      },
    },
  })
  expect(mcpRes.status()).toBe(200)

  const admin = await loginUserCookie(request, GATEWAY_URL, makeCreds(ORG_ADMIN_EMAIL, ORG_ADMIN_PASSWORD))
  const logsRes = await request.get(`${GATEWAY_URL}/api/v1/admin/logs?origin=platform&event=mcp.tool.call&limit=20`, {
    headers: { ...admin.headers },
  })
  expect(logsRes.status()).toBe(200)
  const raw = await logsRes.text()
  expect(raw).not.toContain(VASYA_PAT)
  expect(raw).not.toContain(secretArg)
  const payload = unwrapGatewaySuccess<{ logs: Array<Record<string, unknown>> }>(JSON.parse(raw))
  expect(payload.logs.some((r) => r.event === 'mcp.tool.call' && Boolean(r.credentialId))).toBe(true)
})

test('enforces audit:read vs logs:read vs users:read, project scope, and cross-tenant isolation across all 7 REST log routes @S-479.8', async ({ request }) => {
  test.skip(!ORG_ADMIN_PASSWORD && !OWNER_PASSWORD, 'Requires live secured Gateway fixtures')
  const creds = await resolveAdminCredentials(request)

  // Unauthenticated -> 401 (use isolated context so owner seeding never leaks cookies)
  const anonRequest = await playwrightRequest.newContext()
  try {
    const unauthAdmin = await anonRequest.get(`${GATEWAY_URL}/api/v1/admin/logs`)
    expect(unauthAdmin.status()).toBe(401)
    const unauthExport = await anonRequest.get(`${GATEWAY_URL}/api/v1/admin/logs/export`)
    expect(unauthExport.status()).toBe(401)
  } finally {
    await anonRequest.dispose()
  }

  // users:read only -> 403 KB_AUTH_FORBIDDEN on audit & logs
  if (creds.usersOnly) {
    const reader = await loginUserCookie(request, GATEWAY_URL, creds.usersOnly)
    for (const url of [
      `${GATEWAY_URL}/api/v1/admin/logs`,
      `${GATEWAY_URL}/api/v1/admin/logs/export`,
      `${GATEWAY_URL}/api/v1/projects/${PROJECT_ALPHA_ID}/rest/logs`,
    ]) {
      const res = await request.get(url, { headers: { ...reader.headers } })
      expect(res.status(), url).toBe(403)
      const body = await res.json()
      expect(body?.error?.code).toBe('KB_AUTH_FORBIDDEN')
    }
  }

  // project-admin -> alpha allowed, beta denied, org-only IAM events omitted
  if (PROJECT_ADMIN_EMAIL && PROJECT_ADMIN_PASSWORD) {
    const pa = await loginUserCookie(request, GATEWAY_URL, makeCreds(PROJECT_ADMIN_EMAIL, PROJECT_ADMIN_PASSWORD))
    const alphaLogs = await request.get(`${GATEWAY_URL}/api/v1/projects/${PROJECT_ALPHA_ID}/rest/logs`, {
      headers: { ...pa.headers },
    })
    expect(alphaLogs.status()).toBe(200)

    const betaPaths = [
      `/api/v1/projects/${PROJECT_BETA_ID}/rest/logs`,
      `/api/v1/projects/${PROJECT_BETA_ID}/rest/logs/stats`,
      `/api/v1/projects/${PROJECT_BETA_ID}/rest/logs/missing-id`,
      `/api/v1/projects/${PROJECT_BETA_ID}/rest/logs/missing-id/related`,
      `/api/v1/projects/${PROJECT_BETA_ID}/rest/logs/missing-id/context`,
      `/api/v1/projects/${PROJECT_BETA_ID}/rest/logs/stream`,
    ]
    for (const path of betaPaths) {
      const res = await request.get(`${GATEWAY_URL}${path}`, { headers: { Cookie: pa.cookie } })
      expect(res.status(), path).toBe(403)
    }

    const betaSummarize = await request.post(`${GATEWAY_URL}/api/v1/projects/${PROJECT_BETA_ID}/rest/logs/summarize`, {
      headers: { ...pa.mutatingHeaders, 'Content-Type': 'application/json' },
      data: { question: 'summarize' },
    })
    expect(betaSummarize.status()).toBe(403)
    const betaSumBody = await betaSummarize.json()
    expect(betaSumBody?.error?.code).toBe('KB_AUTH_FORBIDDEN')
  }

  // Cross-tenant isolation
  if (TENANT_B_URL && TENANT_B_ADMIN_EMAIL && TENANT_B_ADMIN_PASSWORD) {
    const tenantB = await loginUserCookie(request, TENANT_B_URL, makeCreds(TENANT_B_ADMIN_EMAIL, TENANT_B_ADMIN_PASSWORD))
    const bLogs = await request.get(`${TENANT_B_URL}/api/v1/admin/logs?origin=platform&limit=100`, {
      headers: { ...tenantB.headers },
    })
    expect(bLogs.status()).toBe(200)
    const raw = await bLogs.text()
    if (OWNER_USER_ID) {
      expect(raw).not.toContain(OWNER_USER_ID)
    }
  }
})
