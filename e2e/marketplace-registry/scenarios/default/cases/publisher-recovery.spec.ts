import { randomBytes } from 'node:crypto'
import { test, expect } from '@playwright/test'
import { unwrapGatewaySuccess } from '@kb-labs/e2e-shared/auth.js'
import { GATEWAY, REGISTRY } from '@kb-labs/e2e-shared/urls.js'
import { createTestTarball } from '../../../fixtures/create-test-tarball.js'

function uniqueHandle(prefix = 'pub'): string {
  return `${prefix}-${randomBytes(4).toString('hex')}`
}

test('S-026.8: unauthenticated publish fails closed and public signup reserves unique registry-author handle @S-026.8', async ({ request }) => {
  const handle = uniqueHandle('s0268')
  const pkgName = `signup-demo-${Date.now()}`
  const tarball = createTestTarball(
    { name: pkgName, version: '1.0.0', description: 'Signed up author pkg' },
    { identity: `@${handle}/${pkgName}` },
  )
  const testPw = `HubTest!${randomBytes(6).toString('hex')}`

  // Publishing before Hub sign-in fails closed
  const unauth = await request.post(`${REGISTRY}/api/v1/packages/publish`, {
    headers: { 'X-Author-Handle': handle },
    multipart: {
      tarball: { name: `${pkgName}-1.0.0.tgz`, mimeType: 'application/octet-stream', buffer: tarball },
      meta: JSON.stringify({
        meta: { name: pkgName, version: '1.0.0', identity: `@${handle}/${pkgName}` },
        visibility: 'public',
        primaryKind: 'plugin',
      }),
    },
  })
  expect(unauth.status()).toBe(401)

  // Reserved handle rejected
  const reserved = await request.post(`${GATEWAY}/auth/signup`, {
    data: { handle: 'kb-labs', password: testPw },
  })
  expect(reserved.status()).toBe(400)

  // Register unique Hub publisher account
  const signup = await request.post(`${GATEWAY}/auth/signup`, {
    data: { handle, password: testPw, tokenName: 'e2e-signup' },
  })
  expect(signup.status()).toBe(201)
  const created = unwrapGatewaySuccess<{
    ok: boolean
    handle: string
    token: string
    scopes: string[]
    recoveryCodes: string[]
  }>(await signup.json())
  expect(created.ok).toBe(true)
  expect(created.handle).toBe(handle)
  expect(created.scopes).toEqual(['registry:publish'])
  expect(created.recoveryCodes).toHaveLength(8)
  expect(new Set(created.recoveryCodes).size).toBe(8)

  // Duplicate handle rejected (case-insensitive)
  const dup = await request.post(`${GATEWAY}/auth/signup`, {
    data: { handle: handle.toUpperCase(), password: testPw },
  })
  expect(dup.status()).toBe(409)

  // Issued PAT publishes cleanly under the reserved handle
  const pub = await request.post(`${REGISTRY}/api/v1/packages/publish`, {
    headers: {
      Authorization: `Bearer ${created.token}`,
      'X-Author-Handle': handle,
    },
    multipart: {
      tarball: { name: `${pkgName}-1.0.0.tgz`, mimeType: 'application/octet-stream', buffer: tarball },
      meta: JSON.stringify({
        meta: { name: pkgName, version: '1.0.0', identity: `@${handle}/${pkgName}` },
        visibility: 'public',
        primaryKind: 'plugin',
      }),
    },
  })
  expect(pub.status()).toBe(201)

  // Scoped registry-author PAT is rejected from non-registry platform mutations
  const nonRegistry = await request.get(`${GATEWAY}/auth/users`, {
    headers: { Authorization: `Bearer ${created.token}` },
  })
  expect([401, 403]).toContain(nonRegistry.status())
})

test('S-026.9: single-use recovery atomically rotates password, revokes prior PAT and remaining codes @S-026.9', async ({ request }) => {
  const handle = uniqueHandle('s0269')
  const oldPassword = 'OldHubPassword!123'
  const newPassword = 'NewHubPassword!456'

  const signup = await request.post(`${GATEWAY}/auth/signup`, {
    data: { handle, password: oldPassword, tokenName: 'e2e-initial' },
  })
  expect(signup.status()).toBe(201)
  const created = unwrapGatewaySuccess<{
    token: string
    recoveryCodes: string[]
  }>(await signup.json())

  // Recover with code #0
  const recover = await request.post(`${GATEWAY}/auth/recover/code`, {
    data: {
      handle,
      code: created.recoveryCodes[0],
      newPassword,
      tokenName: 'e2e-recovered',
    },
  })
  expect(recover.status()).toBe(200)
  const rotated = unwrapGatewaySuccess<{
    ok: boolean
    token: string
    scopes: string[]
    recoveryCodes: string[]
  }>(await recover.json())
  expect(rotated.ok).toBe(true)
  expect(rotated.scopes).toEqual(['registry:publish'])
  expect(rotated.recoveryCodes).toHaveLength(8)
  expect(new Set(rotated.recoveryCodes).size).toBe(8)

  // Old PAT is revoked
  const revName = `rev-${Date.now()}`
  const oldPatPublish = await request.post(`${REGISTRY}/api/v1/packages/publish`, {
    headers: {
      Authorization: `Bearer ${created.token}`,
      'X-Author-Handle': handle,
    },
    multipart: {
      tarball: {
        name: `${revName}-1.0.0.tgz`,
        mimeType: 'application/octet-stream',
        buffer: createTestTarball({ name: revName, version: '1.0.0' }, { identity: `@${handle}/${revName}` }),
      },
      meta: JSON.stringify({
        meta: { name: revName, version: '1.0.0', identity: `@${handle}/${revName}` },
        visibility: 'public',
        primaryKind: 'plugin',
      }),
    },
  })
  expect(oldPatPublish.status()).toBe(401)

  // Consumed code #0 and remaining old code #1 are rejected with KB_AUTH_REQUIRED
  for (const oldCode of [created.recoveryCodes[0], created.recoveryCodes[1]]) {
    const reuse = await request.post(`${GATEWAY}/auth/recover/code`, {
      data: { handle, code: oldCode, newPassword: 'ThirdPassword!789' },
    })
    expect(reuse.status()).toBe(401)
    const errBody = await reuse.json() as { error?: { code?: string } }
    expect(errBody.error?.code).toBe('KB_AUTH_REQUIRED')
  }

  // Old password rejected, new password accepted
  const badLogin = await request.post(`${GATEWAY}/auth/hub/login`, {
    data: { handle, password: oldPassword },
  })
  expect(badLogin.status()).toBe(401)

  const goodLogin = await request.post(`${GATEWAY}/auth/hub/login`, {
    data: { handle, password: newPassword },
  })
  expect(goodLogin.status()).toBe(200)

  // Fresh PAT publishes cleanly
  const pkgName = `recovered-demo-${Date.now()}`
  const pub = await request.post(`${REGISTRY}/api/v1/packages/publish`, {
    headers: {
      Authorization: `Bearer ${rotated.token}`,
      'X-Author-Handle': handle,
    },
    multipart: {
      tarball: {
        name: `${pkgName}-1.0.0.tgz`,
        mimeType: 'application/octet-stream',
        buffer: createTestTarball({ name: pkgName, version: '1.0.0' }, { identity: `@${handle}/${pkgName}` }),
      },
      meta: JSON.stringify({
        meta: { name: pkgName, version: '1.0.0', identity: `@${handle}/${pkgName}` },
        visibility: 'public',
        primaryKind: 'plugin',
      }),
    },
  })
  expect(pub.status()).toBe(201)
})
