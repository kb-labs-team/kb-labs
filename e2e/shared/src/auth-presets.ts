/**
 * Reusable RBAC role and user persona presets for Playwright E2E tests.
 *
 * Provisions real users and custom roles exclusively through Gateway's live
 * HTTP APIs (`/auth/roles`, `/auth/invites`, `/auth/activate`, `/auth/users/:id/roles`).
 * ZERO mocks or synthetic database mutations.
 */

import { randomBytes } from 'node:crypto'
import type { APIRequestContext } from '@playwright/test'
import { unwrapGatewaySuccess } from './auth.js'

const FIXTURE_EMAIL_DOMAINS = new Set([
  'kb-labs.local',
  'e2e.test',
  'acme.test',
  'tenant-a.test',
  'tenant-b.test',
])

function generateFixturePassword(): string {
  return `${randomBytes(12).toString('base64url')}!Aa1`
}

function assertFixtureEmail(email: string, allowArbitraryEmailDomain?: boolean): void {
  if (allowArbitraryEmailDomain) return
  const at = email.lastIndexOf('@')
  const domain = at >= 0 ? email.slice(at + 1).toLowerCase() : ''
  if (!FIXTURE_EMAIL_DOMAINS.has(domain)) {
    throw new Error(
      `Refusing to provision persona with non-fixture email domain "${domain}". Pass allowArbitraryEmailDomain: true only for disposable test tenants.`,
    )
  }
}

export interface RolePreset {
  readonly slug: string
  readonly title: string
  readonly scope: 'organization' | 'project'
  readonly permissions: readonly string[]
  readonly description?: string
}

export interface PersonaPreset {
  readonly key: string
  readonly email: string
  readonly displayName: string
  readonly orgRoleIds: readonly string[]
  readonly projectRoleIds?: readonly string[]
  readonly rolePresets?: readonly RolePresetKey[]
}

export type RolePresetKey = keyof typeof AUTH_ROLE_PRESETS
export type PersonaPresetKey = keyof typeof AUTH_PERSONA_PRESETS

export const AUTH_ROLE_PRESETS = {
  usersOnly: {
    slug: 'preset-users-only',
    title: 'Users Only Reader',
    scope: 'organization',
    permissions: ['users:read'],
    description: 'Least-privilege persona holding only users:read (denied audit and logs).',
  },
  auditOnly: {
    slug: 'preset-audit-only',
    title: 'Audit Only Reader',
    scope: 'organization',
    permissions: ['audit:read'],
    description: 'Least-privilege persona holding only audit:read (no logs:read or users:read).',
  },
  auditAndLogs: {
    slug: 'preset-audit-logs',
    title: 'Audit & Logs Reader',
    scope: 'organization',
    permissions: ['audit:read', 'logs:read'],
    description: 'Auditor persona with both audit:read and correlated technical logs:read.',
  },
  projectViewer: {
    slug: 'preset-project-viewer',
    title: 'Project Viewer',
    scope: 'project',
    permissions: ['projects:read'],
    description: 'Project-scoped read-only member persona.',
  },
} as const satisfies Record<string, RolePreset>

export const AUTH_PERSONA_PRESETS = {
  orgAdmin: {
    key: 'orgAdmin',
    email: 'org-admin@kb-labs.local',
    displayName: 'Org Admin',
    orgRoleIds: ['org-admin'],
  },
  developer: {
    key: 'developer',
    email: 'vasya@kb-labs.local',
    displayName: 'Vasya Developer',
    orgRoleIds: ['org-member'],
  },
  viewer: {
    key: 'viewer',
    email: 'viewer@kb-labs.local',
    displayName: 'Viewer',
    orgRoleIds: ['guest'],
  },
  projectAdmin: {
    key: 'projectAdmin',
    email: 'project-admin@kb-labs.local',
    displayName: 'Project Admin',
    orgRoleIds: ['org-member'],
    projectRoleIds: ['project-admin'],
  },
  usersOnly: {
    key: 'usersOnly',
    email: 'users-only@kb-labs.local',
    displayName: 'Users Only Reader',
    orgRoleIds: [AUTH_ROLE_PRESETS.usersOnly.slug],
    rolePresets: ['usersOnly'],
  },
  auditOnly: {
    key: 'auditOnly',
    email: 'audit-only@kb-labs.local',
    displayName: 'Audit Only Reader',
    orgRoleIds: [AUTH_ROLE_PRESETS.auditOnly.slug],
    rolePresets: ['auditOnly'],
  },
  auditAndLogs: {
    key: 'auditAndLogs',
    email: 'audit-logs@kb-labs.local',
    displayName: 'Audit & Logs Reader',
    orgRoleIds: [AUTH_ROLE_PRESETS.auditAndLogs.slug],
    rolePresets: ['auditAndLogs'],
  },
} as const satisfies Record<string, PersonaPreset>

export interface CookieSession {
  readonly cookie: string
  readonly csrf: string
  readonly headers: Readonly<Record<string, string>>
  readonly mutatingHeaders: Readonly<Record<string, string>>
}

export interface AuthRequestOptions {
  /** Prefix before `/auth/*` routes: `""` (default, direct Gateway) or `"/api"` (Studio proxy). */
  readonly pathPrefix?: '' | '/api'
  /** Explicit tenantId sent on `/auth/login` when needed. */
  readonly tenantId?: string
  /** Optional password overrides keyed by persona key. When omitted, a random strong password is generated per run. */
  readonly passwords?: Partial<Record<string, string>>
  /** Optional projectId for project-scoped personas (e.g. `projectAdmin`). */
  readonly projectId?: string
  /** Explicitly opt in to rewriting manual org roles on an already-existing account (default: false, fails on drift). */
  readonly allowRoleSyncOnExisting?: boolean
  /** Explicitly opt in to reconciling drifted custom role permissions via PUT /auth/roles/:slug. */
  readonly reconcileRolePermissions?: boolean
  /** Allow emails outside the default disposable fixture domain allowlist. */
  readonly allowArbitraryEmailDomain?: boolean
}

export interface PersonaCredentials {
  readonly email: string
  readonly password: string
  readonly tenantId?: string
}

export interface ProvisionedPersona {
  readonly key: string
  readonly userId: string
  readonly email: string
  readonly displayName: string
  readonly password: string
  readonly orgRoleIds: readonly string[]
  readonly created: boolean
  loginCookie(request: APIRequestContext): Promise<CookieSession>
}

interface GatewayUserSummary {
  userId: string
  email?: string
  displayName?: string
  status?: string
  roles?: string[]
  manualRoleIds?: string[]
}

function authUrl(baseUrl: string, path: string, opts?: AuthRequestOptions): string {
  const cleanBase = baseUrl.replace(/\/+$/, '')
  const prefix = opts?.pathPrefix ?? ''
  return `${cleanBase}${prefix}${path}`
}

function buildCookieSession(baseUrl: string, setCookieHeaders: string[]): CookieSession {
  const parts: string[] = []
  let csrf = ''
  for (const raw of setCookieHeaders) {
    const first = raw.split(';', 1)[0] ?? ''
    if (!first) continue
    parts.push(first)
    const eq = first.indexOf('=')
    if (eq > 0 && first.slice(0, eq).trim().toLowerCase().includes('csrf')) {
      csrf = decodeURIComponent(first.slice(eq + 1))
    }
  }
  const cookie = parts.join('; ')
  const origin = new URL(baseUrl).origin
  const headers: Record<string, string> = cookie ? { Cookie: cookie } : {}
  const mutatingHeaders: Record<string, string> = {
    ...headers,
    Origin: origin,
    'Sec-Fetch-Site': 'same-origin',
    ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
  }
  return { cookie, csrf, headers, mutatingHeaders }
}

/**
 * Extract the raw invite activation token from Gateway's `/auth/invites` response.
 */
export function extractActivationToken(payload: unknown): string {
  const data = unwrapGatewaySuccess<{
    token?: string
    activationToken?: string
    activationUrl?: string
    invite?: { token?: string; activationToken?: string; activationUrl?: string }
  }>(payload)
  const direct = data?.token ?? data?.activationToken ?? data?.invite?.token ?? data?.invite?.activationToken
  if (typeof direct === 'string' && direct.length > 0) return direct

  const rawUrl = data?.activationUrl ?? data?.invite?.activationUrl ?? ''
  if (rawUrl) {
    const parsed = new URL(rawUrl, 'http://localhost')
    const queryToken = parsed.searchParams.get('inviteToken') ?? parsed.searchParams.get('token')
    if (queryToken) return queryToken
    const marker = '/activate/'
    const idx = parsed.pathname.indexOf(marker)
    if (idx >= 0) {
      const seg = parsed.pathname.slice(idx + marker.length).split('/', 1)[0] ?? ''
      if (seg) return decodeURIComponent(seg)
    }
  }
  throw new Error('Could not extract invite activation token from /auth/invites response')
}

/**
 * Authenticate a user via `/auth/login` and return cookie + CSRF headers.
 */
export async function loginUserCookie(
  request: APIRequestContext,
  baseUrl: string,
  creds: PersonaCredentials,
  opts?: AuthRequestOptions,
): Promise<CookieSession> {
  const res = await request.post(authUrl(baseUrl, '/auth/login', opts), {
    data: {
      email: creds.email,
      password: creds.password,
      ...((creds.tenantId ?? opts?.tenantId) ? { tenantId: creds.tenantId ?? opts?.tenantId } : {}),
    },
  })
  if (!res.ok()) {
    throw new Error(`login failed for ${creds.email}: ${res.status()} ${await res.text()}`)
  }
  const setCookies = res
    .headersArray()
    .filter((h) => h.name.toLowerCase() === 'set-cookie')
    .map((h) => h.value)
  return buildCookieSession(baseUrl, setCookies)
}

/**
 * Idempotently ensure a custom RBAC role exists with the preset's permissions.
 * Checks `GET /auth/roles` first to avoid noisy duplicate-create audit errors.
 */
export async function ensureCustomRole(
  request: APIRequestContext,
  baseUrl: string,
  adminSession: CookieSession,
  preset: RolePreset,
  opts?: AuthRequestOptions,
): Promise<'created' | 'exists' | 'updated'> {
  const listRes = await request.get(authUrl(baseUrl, '/auth/roles', opts), {
    headers: { ...adminSession.headers },
  })
  if (listRes.ok()) {
    const payload = unwrapGatewaySuccess<
      | { roles?: Array<{ roleId?: string; slug?: string; permissions?: string[] }> }
      | Array<{ roleId?: string; slug?: string; permissions?: string[] }>
    >(await listRes.json())
    const list = Array.isArray(payload) ? payload : Array.isArray(payload?.roles) ? payload.roles : []
    const existing = list.find((r) => r.roleId === preset.slug || r.slug === preset.slug)
    if (existing) {
      if (opts?.reconcileRolePermissions && Array.isArray(existing.permissions)) {
        const cur = new Set(existing.permissions)
        const desired = new Set(preset.permissions)
        const matches = cur.size === desired.size && [...desired].every((p) => cur.has(p))
        if (!matches) {
          const updateRes = await request.put(
            authUrl(baseUrl, `/auth/roles/${encodeURIComponent(preset.slug)}`, opts),
            {
              headers: { ...adminSession.mutatingHeaders, 'Content-Type': 'application/json' },
              data: {
                title: preset.title,
                permissions: [...preset.permissions],
                ...(preset.description ? { description: preset.description } : {}),
              },
            },
          )
          if (!updateRes.ok()) {
            throw new Error(`reconcile role ${preset.slug} failed: ${updateRes.status()} ${await updateRes.text()}`)
          }
          return 'updated'
        }
      }
      return 'exists'
    }
  }

  const createRes = await request.post(authUrl(baseUrl, '/auth/roles', opts), {
    headers: { ...adminSession.mutatingHeaders, 'Content-Type': 'application/json' },
    data: {
      slug: preset.slug,
      title: preset.title,
      scope: preset.scope,
      permissions: [...preset.permissions],
      ...(preset.description ? { description: preset.description } : {}),
    },
  })
  if (createRes.ok()) return 'created'
  if (createRes.status() === 409) return 'exists'
  const errText = await createRes.text()
  if (createRes.status() === 400 && /already exists/i.test(errText)) return 'exists'
  throw new Error(`ensureCustomRole(${preset.slug}) failed: ${createRes.status()} ${errText}`)
}

async function listTenantUsers(
  request: APIRequestContext,
  baseUrl: string,
  adminSession: CookieSession,
  opts?: AuthRequestOptions,
): Promise<GatewayUserSummary[]> {
  const res = await request.get(authUrl(baseUrl, '/auth/users', opts), {
    headers: { ...adminSession.headers },
  })
  if (!res.ok()) {
    throw new Error(`listTenantUsers failed: ${res.status()} ${await res.text()}`)
  }
  const payload = unwrapGatewaySuccess<{ users?: GatewayUserSummary[] }>(await res.json())
  return Array.isArray(payload?.users) ? payload.users : []
}

/**
 * Idempotently provision a persona via `/auth/invites` + `/auth/activate`,
 * ensure its org role bindings match via `PUT /auth/users/:id/roles`, and
 * return its resolved `userId` and bound `loginCookie()` helper.
 */
export async function provisionUserPersona(
  request: APIRequestContext,
  baseUrl: string,
  adminSession: CookieSession,
  persona: PersonaPreset,
  opts?: AuthRequestOptions,
): Promise<ProvisionedPersona> {
  assertFixtureEmail(persona.email, opts?.allowArbitraryEmailDomain)

  if (persona.rolePresets) {
    for (const roleKey of persona.rolePresets) {
      await ensureCustomRole(request, baseUrl, adminSession, AUTH_ROLE_PRESETS[roleKey], opts)
    }
  }

  const givenPwd = opts?.passwords?.[persona.key]
  const existingUsers = await listTenantUsers(request, baseUrl, adminSession, opts)
  let matched = existingUsers.find((u) => (u.email ?? '').toLowerCase() === persona.email.toLowerCase())
  let created = false
  let pwd = givenPwd

  if (!matched) {
    pwd = givenPwd ?? generateFixturePassword()
    const projectPolicies =
      opts?.projectId && persona.projectRoleIds && persona.projectRoleIds.length > 0
        ? [{ projectId: opts.projectId, roleIds: [...persona.projectRoleIds] }]
        : undefined

    const inviteRes = await request.post(authUrl(baseUrl, '/auth/invites', opts), {
      headers: { ...adminSession.mutatingHeaders, 'Content-Type': 'application/json' },
      data: {
        email: persona.email,
        authMode: 'password',
        orgRoleIds: [...persona.orgRoleIds],
        ...(projectPolicies ? { projectPolicies } : {}),
      },
    })
    if (!inviteRes.ok()) {
      throw new Error(`invite failed for ${persona.email}: ${inviteRes.status()} ${await inviteRes.text()}`)
    }
    const token = extractActivationToken(await inviteRes.json())
    const activateRes = await request.post(authUrl(baseUrl, '/auth/activate', opts), {
      headers: { 'Content-Type': 'application/json' },
      data: { token, password: pwd },
    })
    if (!activateRes.ok()) {
      throw new Error(`activate failed for ${persona.email}: ${activateRes.status()} ${await activateRes.text()}`)
    }
    created = true
    const refreshed = await listTenantUsers(request, baseUrl, adminSession, opts)
    matched = refreshed.find((u) => (u.email ?? '').toLowerCase() === persona.email.toLowerCase())
  }

  if (!matched?.userId) {
    throw new Error(`Provisioned persona ${persona.email} not found in GET /auth/users`)
  }
  if (!pwd) {
    throw new Error(
      `Pre-existing persona "${persona.email}" already exists; cannot invent a password for it. Pass opts.passwords["${persona.key}"] or use an isolated tenant.`,
    )
  }

  // Never silently overwrite roles on pre-existing accounts unless explicitly opted in.
  const currentManual = new Set(matched.manualRoleIds ?? matched.roles ?? [])
  const desired = [...persona.orgRoleIds]
  const rolesMatch = desired.every((id) => currentManual.has(id)) && currentManual.size === desired.length
  if (!rolesMatch) {
    if (!created && !opts?.allowRoleSyncOnExisting) {
      throw new Error(
        `Refusing to modify roles on pre-existing account "${persona.email}" (current=[${[...currentManual].join(',')}], preset=[${desired.join(',')}]). Use an isolated tenant or pass allowRoleSyncOnExisting: true.`,
      )
    }
    const assignRes = await request.put(
      authUrl(baseUrl, `/auth/users/${encodeURIComponent(matched.userId)}/roles`, opts),
      {
        headers: { ...adminSession.mutatingHeaders, 'Content-Type': 'application/json' },
        data: { roleIds: desired },
      },
    )
    if (!assignRes.ok()) {
      throw new Error(`role sync failed for ${persona.email}: ${assignRes.status()} ${await assignRes.text()}`)
    }
  }

  return {
    key: persona.key,
    userId: matched.userId,
    email: persona.email,
    displayName: persona.displayName,
    password: pwd,
    orgRoleIds: [...persona.orgRoleIds],
    created,
    loginCookie: (req: APIRequestContext) =>
      loginUserCookie(req, baseUrl, { email: persona.email, password: pwd }, opts),
  }
}

/**
 * Login as the owner/bootstrap admin and idempotently seed a set of canonical
 * persona presets in one call.
 */
export async function seedAuthPersonas<K extends PersonaPresetKey>(
  request: APIRequestContext,
  baseUrl: string,
  ownerCreds: PersonaCredentials,
  keys: readonly K[],
  opts?: AuthRequestOptions,
): Promise<Record<K, ProvisionedPersona>> {
  const adminSession = await loginUserCookie(request, baseUrl, ownerCreds, opts)
  const seeded = {} as Record<K, ProvisionedPersona>
  for (const key of keys) {
    seeded[key] = await provisionUserPersona(request, baseUrl, adminSession, AUTH_PERSONA_PRESETS[key], opts)
  }
  return seeded
}
