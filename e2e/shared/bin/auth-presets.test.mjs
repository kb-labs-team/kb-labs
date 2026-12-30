import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import ts from 'typescript'

async function loadAuthPresets(dir) {
  const presetsSrc = await readFile(new URL('../src/auth-presets.ts', import.meta.url), 'utf8')
  await writeFile(join(dir, 'package.json'), '{"type":"module"}')
  await writeFile(
    join(dir, 'auth.js'),
    'export function unwrapGatewaySuccess(v) { return v && typeof v === "object" && "ok" in v && v.ok === true && "data" in v ? v.data : v; }\n',
  )
  await writeFile(
    join(dir, 'auth-presets.js'),
    ts.transpileModule(presetsSrc, {
      compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 },
    }).outputText,
  )
  return import(pathToFileURL(join(dir, 'auth-presets.js')).href)
}

function makeRequestAdapter() {
  const send = async (method, url, opts = {}) => {
    const headers = { ...(opts.headers ?? {}) }
    let body
    if (opts.data !== undefined) {
      headers['Content-Type'] = 'application/json'
      body = JSON.stringify(opts.data)
    }
    const res = await fetch(url, { method, headers, body })
    const rawCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []
    const text = await res.text()
    return {
      ok: () => res.ok,
      status: () => res.status,
      headersArray: () => rawCookies.map((value) => ({ name: 'set-cookie', value })),
      text: async () => text,
      json: async () => JSON.parse(text),
    }
  }
  return {
    get: (url, opts) => send('GET', url, opts),
    post: (url, opts) => send('POST', url, opts),
    put: (url, opts) => send('PUT', url, opts),
  }
}

test('AUTH_ROLE_PRESETS and AUTH_PERSONA_PRESETS have unique keys, slugs, emails, and non-empty permissions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'auth-presets-invariants-'))
  try {
    const { AUTH_ROLE_PRESETS, AUTH_PERSONA_PRESETS } = await loadAuthPresets(dir)
    const slugs = new Set()
    for (const [key, role] of Object.entries(AUTH_ROLE_PRESETS)) {
      assert.ok(role.slug && role.title, `role ${key} must have slug and title`)
      assert.ok(!slugs.has(role.slug), `duplicate role slug: ${role.slug}`)
      slugs.add(role.slug)
      assert.ok(role.scope === 'organization' || role.scope === 'project', `invalid scope on ${key}`)
      assert.ok(Array.isArray(role.permissions) && role.permissions.length > 0, `empty permissions on ${key}`)
    }
    const emails = new Set()
    for (const [key, persona] of Object.entries(AUTH_PERSONA_PRESETS)) {
      assert.equal(persona.key, key)
      assert.ok(persona.email.includes('@'), `invalid email on ${key}`)
      assert.ok(!emails.has(persona.email), `duplicate email: ${persona.email}`)
      emails.add(persona.email)
      assert.equal('defaultPassword' in persona, false, `persona ${key} must not embed hardcoded defaultPassword`)
      assert.ok(persona.orgRoleIds.length > 0, `persona ${key} must declare orgRoleIds`)
      for (const rk of persona.rolePresets ?? []) {
        assert.ok(AUTH_ROLE_PRESETS[rk], `unknown rolePreset ${rk} on ${key}`)
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('seedAuthPersonas provisions custom roles and users idempotently via Gateway auth envelopes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'auth-presets-server-'))
  const roles = new Map()
  const users = new Map()
  const invites = new Map()
  let nextUser = 1

  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const writeJson = (status, data, extraHeaders = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...extraHeaders })
      res.end(JSON.stringify(data))
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/login') {
      if (body.email !== 'owner@kb-labs.local') {
        const matchedUser = [...users.values()].find((u) => u.email === body.email)
        if (!matchedUser || matchedUser.password !== body.password) {
          return writeJson(401, { ok: false, error: { code: 'KB_AUTH_INVALID_CREDENTIALS' } })
        }
      }
      return writeJson(
        200,
        { ok: true },
        {
          'Set-Cookie': [
            'kb_access=tok-owner; Path=/; HttpOnly',
            'kb_csrf=csrf-123; Path=/',
          ],
        },
      )
    }
    if (req.method === 'GET' && url.pathname === '/api/auth/roles') {
      return writeJson(200, { ok: true, data: { roles: [...roles.values()].map((r) => ({ roleId: r.slug, slug: r.slug })) } })
    }
    if (req.method === 'POST' && url.pathname === '/api/auth/roles') {
      if (roles.has(body.slug)) {
        return writeJson(400, { ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID', message: `Role "${body.slug}" already exists` } })
      }
      roles.set(body.slug, body)
      return writeJson(201, { ok: true, data: { role: body } })
    }
    if (req.method === 'GET' && url.pathname === '/api/auth/users') {
      return writeJson(200, { ok: true, data: { users: [...users.values()] } })
    }
    if (req.method === 'POST' && url.pathname === '/api/auth/invites') {
      const token = `inv-${nextUser}`
      invites.set(token, body)
      return writeJson(201, {
        inviteId: `id-${nextUser}`,
        activationUrl: `http://127.0.0.1/activate/${token}`,
      })
    }
    if (req.method === 'POST' && url.pathname === '/api/auth/activate') {
      const inv = invites.get(body.token)
      if (!inv) return writeJson(422, { ok: false })
      const userId = `u-${nextUser++}`
      users.set(userId, {
        userId,
        email: inv.email,
        password: body.password,
        status: 'active',
        roles: [...(inv.orgRoleIds ?? [])],
        manualRoleIds: [...(inv.orgRoleIds ?? [])],
      })
      return writeJson(200, { ok: true })
    }
    if (req.method === 'PUT' && url.pathname.startsWith('/api/auth/users/') && url.pathname.endsWith('/roles')) {
      const userId = decodeURIComponent(url.pathname.split('/')[4] ?? '')
      const user = users.get(userId)
      if (!user) return writeJson(404, { ok: false })
      user.roles = [...(body.roleIds ?? [])]
      user.manualRoleIds = [...(body.roleIds ?? [])]
      return writeJson(200, { ok: true })
    }
    return writeJson(404, { error: 'not found', path: url.pathname })
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}`

  try {
    const { seedAuthPersonas } = await loadAuthPresets(dir)
    const request = makeRequestAdapter()
    const first = await seedAuthPersonas(
      request,
      baseUrl,
      { email: 'owner@kb-labs.local', password: 'test-owner-password-2026' },
      ['developer', 'auditOnly', 'usersOnly'],
      { pathPrefix: '/api' },
    )
    assert.equal(first.developer.created, true)
    assert.equal(first.auditOnly.created, true)
    assert.equal(first.usersOnly.created, true)
    assert.ok(roles.has('preset-audit-only'))
    assert.ok(roles.has('preset-users-only'))

    // Pre-existing persona without explicit password must fail rather than invent a mismatched password.
    await assert.rejects(
      () =>
        seedAuthPersonas(
          request,
          baseUrl,
          { email: 'owner@kb-labs.local', password: 'test-owner-password-2026' },
          ['developer'],
          { pathPrefix: '/api' },
        ),
      /cannot invent a password/,
    )

    // Second run with the real known passwords must be completely idempotent and authenticate.
    const second = await seedAuthPersonas(
      request,
      baseUrl,
      { email: 'owner@kb-labs.local', password: 'test-owner-password-2026' },
      ['developer', 'auditOnly', 'usersOnly'],
      {
        pathPrefix: '/api',
        passwords: {
          developer: first.developer.password,
          auditOnly: first.auditOnly.password,
          usersOnly: first.usersOnly.password,
        },
      },
    )
    assert.equal(second.developer.created, false)
    assert.equal(second.developer.userId, first.developer.userId)
    assert.equal(second.auditOnly.userId, first.auditOnly.userId)
    assert.equal(users.size, 3)

    const session = await second.auditOnly.loginCookie(request)
    assert.equal(session.csrf, 'csrf-123')
    assert.equal(session.mutatingHeaders['X-CSRF-Token'], 'csrf-123')
    assert.ok(first.developer.password.length >= 16)

    // Refuse overwriting drifted roles on an existing account unless explicitly opted in.
    const devUser = users.get(first.developer.userId)
    devUser.roles = ['custom-other']
    devUser.manualRoleIds = ['custom-other']
    await assert.rejects(
      () =>
        seedAuthPersonas(
          request,
          baseUrl,
          { email: 'owner@kb-labs.local', password: 'test-owner-password-2026' },
          ['developer'],
          { pathPrefix: '/api', passwords: { developer: first.developer.password } },
        ),
      /Refusing to modify roles/,
    )
    const synced = await seedAuthPersonas(
      request,
      baseUrl,
      { email: 'owner@kb-labs.local', password: 'test-owner-password-2026' },
      ['developer'],
      { pathPrefix: '/api', allowRoleSyncOnExisting: true, passwords: { developer: first.developer.password } },
    )
    assert.equal(synced.developer.userId, first.developer.userId)
    assert.deepEqual(devUser.manualRoleIds, ['org-member'])
  } finally {
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
})
