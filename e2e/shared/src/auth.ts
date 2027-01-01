import { request as playwrightRequest, type APIRequestContext } from '@playwright/test'
import { GATEWAY } from './urls.js'

const E2E_ADMIN_EMAIL = process.env['GATEWAY_BOOTSTRAP_ADMIN_EMAIL'] ?? 'admin@e2e.test'
const E2E_ADMIN_PASSWORD = process.env['GATEWAY_BOOTSTRAP_ADMIN_PASSWORD'] ?? 'E2eBootstrapPass1!'
const E2E_ADMIN_TENANT = process.env['GATEWAY_BOOTSTRAP_TENANT_ID'] ?? 'kblabs-cloud'

export interface AuthCredentials {
  clientId: string
  clientSecret: string
  hostId: string
  namespaceId: string
}

export interface AuthTokens {
  accessToken: string
  refreshToken?: string
}

export function unwrapGatewaySuccess<T>(value: unknown): T {
  if (value && typeof value === 'object' && 'ok' in value && value.ok === true && 'data' in value) {
    return value.data as T
  }
  return value as T
}

/** Establish the seeded admin session; Playwright retains the session cookies. */
export async function loginAdmin(request: APIRequestContext): Promise<void> {
  // Login as bootstrap admin — pass tenantId explicitly (no subdomain in E2E).
  const loginRes = await request.post(`${GATEWAY}/auth/login`, {
    data: { email: E2E_ADMIN_EMAIL, password: E2E_ADMIN_PASSWORD, tenantId: E2E_ADMIN_TENANT },
  })
  if (loginRes.ok()) {
    return
  }
  if (
    loginRes.status() === 404
    && process.env['KB_SECURED_MODE'] !== '1'
    && process.env['KB_SECURED_MODE'] !== 'true'
    && process.env['KB_ACCESS_MODE'] !== 'secured'
  ) {
    const healthRes = await request.get(`${GATEWAY}/health/auth`).catch(() => null)
    if (healthRes?.ok()) {
      const health = unwrapGatewaySuccess<{ ok?: unknown; authEnabled?: unknown } | null>(
        await healthRes.json().catch(() => null),
      )
      if (health?.authEnabled === false) {
        return
      }
    }
  }
  throw new Error(`admin login failed: ${loginRes.status()} ${await loginRes.text()}`)
}

/**
 * Read the `kb_csrf` cookie from a Playwright `APIRequestContext` and return
 * the matching `X-CSRF-Token` header for cookie-authenticated unsafe mutations.
 */
export async function csrfHeadersFromContext(
  request: APIRequestContext,
): Promise<Record<string, string>> {
  const state = await request.storageState().catch(() => ({ cookies: [] }))
  const csrf = state.cookies.find((c) => c.name === 'kb_csrf')?.value
  return csrf ? { 'X-CSRF-Token': decodeURIComponent(csrf) } : {}
}

/**
 * Register a new machine agent via the admin user session.
 * Flow: login as bootstrap admin via CLI Bearer → POST /auth/register.
 * The registration session is isolated from later machine-token requests.
 */
export async function registerAgent(
  _request: APIRequestContext,
  name = 'e2e-test-agent',
): Promise<AuthCredentials> {
  const adminRequest = await playwrightRequest.newContext()
  try {
    const adminToken = await getAdminAccessToken(adminRequest)

    const regRes = await adminRequest.post(`${GATEWAY}/auth/register`, {
      headers: { Authorization: `Bearer ${adminToken}` },
      data: { name, capabilities: [] },
    })
    if (!regRes.ok()) {
      throw new Error(`register failed: ${regRes.status()} ${await regRes.text()}`)
    }
    return unwrapGatewaySuccess<AuthCredentials>(await regRes.json())
  } finally {
    await adminRequest.dispose()
  }
}

/** Exchange credentials for a JWT access token. */
export async function issueToken(
  request: APIRequestContext,
  creds: Pick<AuthCredentials, 'clientId' | 'clientSecret'>,
): Promise<AuthTokens> {
  const res = await request.post(`${GATEWAY}/auth/token`, {
    data: { clientId: creds.clientId, clientSecret: creds.clientSecret },
  })
  if (!res.ok()) throw new Error(`token failed: ${res.status()} ${await res.text()}`)
  return unwrapGatewaySuccess<AuthTokens>(await res.json())
}

export interface HostEnrollment {
  token: string
  namespaceId: string
  expiresAt: number
}

/**
 * Login as bootstrap admin via CLI Bearer flow (POST /auth/login/cli).
 * Returns a human admin access token carrying full tenant-admin permissions
 * (including PLATFORM_SETTINGS_READ, PLATFORM_SETTINGS_WRITE, PLUGINS_READ,
 * and PLUGINS_WRITE) with no cookies and no CSRF requirement.
 */
export async function getAdminAccessToken(request: APIRequestContext): Promise<string> {
  const res = await request.post(`${GATEWAY}/auth/login/cli`, {
    data: { email: E2E_ADMIN_EMAIL, password: E2E_ADMIN_PASSWORD, tenantId: E2E_ADMIN_TENANT },
  })
  if (!res.ok()) {
    throw new Error(`admin CLI login failed: ${res.status()} ${await res.text()}`)
  }
  const { accessToken } = unwrapGatewaySuccess<AuthTokens>(await res.json())
  if (!accessToken) {
    throw new Error('admin CLI login returned no accessToken')
  }
  return accessToken
}

/**
 * Issue a single-use host enrollment token (`kbl_enroll_*`) via
 * POST /hosts/enrollments as the bootstrap admin, scoped to `namespaceId`
 * (or the admin's tenant namespace when omitted).
 */
export async function createHostEnrollmentToken(
  request: APIRequestContext,
  options?: { namespaceId?: string; adminToken?: string },
): Promise<HostEnrollment> {
  const adminToken = options?.adminToken ?? await getAdminAccessToken(request)
  const res = await request.post(`${GATEWAY}/hosts/enrollments`, {
    headers: { Authorization: `Bearer ${adminToken}` },
    data: options?.namespaceId ? { namespaceId: options.namespaceId } : {},
  })
  if (!res.ok()) {
    throw new Error(`host enrollment failed: ${res.status()} ${await res.text()}`)
  }
  return unwrapGatewaySuccess<HostEnrollment>(await res.json())
}

/** Register agent and immediately issue a token. Returns the access token string. */
export async function getAccessToken(request: APIRequestContext): Promise<string> {
  const creds = await registerAgent(request)
  const tokens = await issueToken(request, creds)
  return tokens.accessToken
}
