import { randomBytes } from 'node:crypto'
import { request as playwrightRequest, type APIRequestContext } from '@playwright/test'
import {
  csrfHeadersFromContext,
  issueToken,
  loginAdmin,
  registerAgent,
  unwrapGatewaySuccess,
} from '@kb-labs/e2e-shared/auth.js'
import { GATEWAY } from '@kb-labs/e2e-shared/urls.js'

const TEST_USER_PASSWORD = process.env['E2E_REGISTRY_AUTHOR_PASSWORD'] ?? 'RegistryAuthorPass1!'

export interface RegistryIdentity {
  accessToken: string
  /** Canonical server-derived RegistryPublisherPrincipal ID (`user:<tenantId>:<userId>`). */
  namespaceId: string
  userId: string
  tenantId: string
  tokenId: string
  email: string
}

export interface CreateScopedIdentityOptions {
  /** Org role IDs assigned to the invited user (defaults to `['registry-author']`). */
  orgRoleIds?: string[]
  /** Explicit PAT permission allowlist (`null` = unrestricted token inheriting user roles). */
  allowedPermissions?: string[] | null
  /** Optional email prefix for readability in diagnostics. */
  prefix?: string
}

function extractInviteToken(activationUrl: string): string {
  const parsed = new URL(activationUrl)
  return parsed.searchParams.get('token') || parsed.pathname.split('/').filter(Boolean).at(-1) || ''
}

/**
 * Create an isolated human user inside the E2E tenant, assign the requested
 * org role(s), activate the account, and issue a scoped PAT.
 *
 * Uses `registry-author` + `allowedPermissions: ['registry:publish']` by default
 * so every publisher gets a distinct `RegistryPublisherPrincipal` ID even within
 * the same tenant (P0.1 / P0.2).
 */
export async function createScopedIdentity(
  options: CreateScopedIdentityOptions = {},
): Promise<RegistryIdentity> {
  const orgRoleIds = options.orgRoleIds ?? ['registry-author']
  const allowedPermissions =
    options.allowedPermissions === undefined ? ['registry:publish'] : options.allowedPermissions
  const prefix = options.prefix ?? 'reg-author'
  const email = `${prefix}-${randomBytes(5).toString('hex')}@e2e.test`

  const adminCtx: APIRequestContext = await playwrightRequest.newContext({
    storageState: { cookies: [], origins: [] },
  })
  const userCtx: APIRequestContext = await playwrightRequest.newContext({
    storageState: { cookies: [], origins: [] },
  })
  try {
    await loginAdmin(adminCtx)
    const adminCsrf = await csrfHeadersFromContext(adminCtx)
    const inviteRes = await adminCtx.post(`${GATEWAY}/auth/invites`, {
      headers: {
        'Sec-Fetch-Site': 'same-origin',
        ...adminCsrf,
      },
      data: { email, orgRoleIds, authMode: 'password' },
    })
    if (!inviteRes.ok()) {
      throw new Error(`Registry author invite failed: ${inviteRes.status()} ${await inviteRes.text()}`)
    }
    const { activationUrl } = unwrapGatewaySuccess<{ activationUrl: string }>(await inviteRes.json())
    const token = extractInviteToken(activationUrl)
    if (!token) {
      throw new Error('Gateway invite response omitted activation token')
    }

    const activateRes = await userCtx.post(`${GATEWAY}/auth/activate`, {
      headers: { 'Sec-Fetch-Site': 'same-origin' },
      data: { token, password: TEST_USER_PASSWORD },
    })
    if (!activateRes.ok()) {
      throw new Error(`Registry author activation failed: ${activateRes.status()} ${await activateRes.text()}`)
    }

    const meRes = await userCtx.get(`${GATEWAY}/auth/me`)
    if (!meRes.ok()) {
      throw new Error(`GET /auth/me failed: ${meRes.status()} ${await meRes.text()}`)
    }
    const me = unwrapGatewaySuccess<{ user?: { userId?: string; tenantId?: string }; userId?: string; tenantId?: string }>(
      await meRes.json(),
    )
    const userId = me.user?.userId ?? me.userId
    const tenantId = me.user?.tenantId ?? me.tenantId
    if (!userId || !tenantId) {
      throw new Error(`Gateway /auth/me omitted userId/tenantId: ${JSON.stringify(me)}`)
    }

    const userCsrf = await csrfHeadersFromContext(userCtx)
    const tokenRes = await userCtx.post(`${GATEWAY}/auth/tokens`, {
      headers: {
        'Sec-Fetch-Site': 'same-origin',
        ...userCsrf,
      },
      data: {
        name: `e2e-${prefix}`,
        expiresInDays: 1,
        allowedPermissions,
      },
    })
    if (!tokenRes.ok()) {
      throw new Error(`PAT issuance failed: ${tokenRes.status()} ${await tokenRes.text()}`)
    }
    const issued = unwrapGatewaySuccess<{ token: string; tokenRecord: { tokenId: string } }>(
      await tokenRes.json(),
    )
    if (!issued.token || !issued.tokenRecord?.tokenId) {
      throw new Error('Gateway omitted issued PAT token')
    }

    return {
      accessToken: issued.token,
      namespaceId: `user:${tenantId}:${userId}`,
      userId,
      tenantId,
      tokenId: issued.tokenRecord.tokenId,
      email,
    }
  } finally {
    await Promise.all([adminCtx.dispose(), userCtx.dispose()])
  }
}

export async function createRegistryIdentity(): Promise<RegistryIdentity> {
  return createScopedIdentity()
}

export async function getAccessToken(): Promise<string> {
  return (await createRegistryIdentity()).accessToken
}

/** Legacy machine agent helper retained strictly for negative P0.2 auth tests. */
export async function createMachineIdentity(): Promise<{ accessToken: string; namespaceId: string }> {
  const registration = await playwrightRequest.newContext({
    storageState: { cookies: [], origins: [] },
  })
  try {
    const credentials = await registerAgent(registration)
    const { accessToken } = await issueToken(registration, credentials)
    if (!credentials.namespaceId || !accessToken) {
      throw new Error('Gateway omitted the machine identity')
    }
    return { accessToken, namespaceId: credentials.namespaceId }
  } finally {
    await registration.dispose()
  }
}
