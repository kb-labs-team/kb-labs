import { randomBytes } from 'node:crypto'
import { test, expect } from '@playwright/test'
import { REGISTRY } from '@kb-labs/e2e-shared/urls.js'
import { createRegistryIdentity } from '../../../fixtures/identity.js'
import { createTestTarball } from '../../../fixtures/create-test-tarball.js'

function uniqueHandle(prefix = 'own'): string {
  return `${prefix}-${randomBytes(4).toString('hex')}`
}

test('P0.1: two registry-author publishers in the same tenant cannot access or mutate each other @S-026.10', async ({ request }) => {
  const alice = await createRegistryIdentity()
  const bob = await createRegistryIdentity()

  expect(alice.tenantId).toBe(bob.tenantId)
  expect(alice.userId).not.toBe(bob.userId)
  expect(alice.namespaceId).not.toBe(bob.namespaceId)

  const handle = uniqueHandle('alice')
  const pkgName = `priv-${Date.now()}`
  const tarball = createTestTarball(
    { name: pkgName, version: '1.0.0', description: 'Private pkg' },
    { identity: `@${handle}/${pkgName}` },
  )

  const pub = await request.post(`${REGISTRY}/api/v1/packages/publish`, {
    headers: { Authorization: `Bearer ${alice.accessToken}`, 'X-Author-Handle': handle },
    multipart: {
      tarball: { name: `${pkgName}-1.0.0.tgz`, mimeType: 'application/octet-stream', buffer: tarball },
      meta: JSON.stringify({
        meta: { name: pkgName, version: '1.0.0', identity: `@${handle}/${pkgName}` },
        visibility: 'private',
        primaryKind: 'plugin',
      }),
    },
  })
  expect(pub.status()).toBe(201)

  const bobHeaders = { Authorization: `Bearer ${bob.accessToken}` }

  // Bob cannot publish a new version or new package under Alice's handle
  const evilName = `evil-${Date.now()}`
  const evilTarball = createTestTarball(
    { name: evilName, version: '1.0.0', description: 'Hijack attempt' },
    { identity: `@${handle}/${evilName}` },
  )
  const hijack = await request.post(`${REGISTRY}/api/v1/packages/publish`, {
    headers: { ...bobHeaders, 'X-Author-Handle': handle },
    multipart: {
      tarball: { name: `${evilName}-1.0.0.tgz`, mimeType: 'application/octet-stream', buffer: evilTarball },
      meta: JSON.stringify({
        meta: { name: evilName, version: '1.0.0', identity: `@${handle}/${evilName}` },
        visibility: 'public',
        primaryKind: 'plugin',
      }),
    },
  })
  expect(hijack.status()).toBe(403)

  // Bob cannot read private metadata, tarball, or mutate meta/yank/deprecate/promote/share
  expect((await request.get(`${REGISTRY}/api/v1/packages/${handle}/${pkgName}`, { headers: bobHeaders })).status()).toBe(403)
  expect((await request.get(`${REGISTRY}/api/v1/packages/${handle}/${pkgName}/1.0.0/tarball`, { headers: bobHeaders })).status()).toBe(404)
  expect((await request.patch(`${REGISTRY}/api/v1/packages/${handle}/${pkgName}/meta`, { headers: bobHeaders, data: { description: 'hijacked' } })).status()).toBe(403)
  expect((await request.post(`${REGISTRY}/api/v1/packages/${handle}/${pkgName}/1.0.0/yank`, { headers: bobHeaders, data: { reason: 'hijack' } })).status()).toBe(403)
  expect((await request.post(`${REGISTRY}/api/v1/packages/${handle}/${pkgName}/deprecate`, { headers: bobHeaders, data: { message: 'hijack' } })).status()).toBe(403)
  expect((await request.post(`${REGISTRY}/api/v1/packages/${handle}/${pkgName}/channels/canary/promote`, { headers: bobHeaders, data: { version: '1.0.0' } })).status()).toBe(403)
  expect((await request.post(`${REGISTRY}/api/v1/packages/${handle}/${pkgName}/share/token`, { headers: bobHeaders, data: { ttlDays: 1 } })).status()).toBe(403)
  expect((await request.post(`${REGISTRY}/api/v1/packages/${handle}/${pkgName}/share/allowlist`, { headers: bobHeaders, data: { namespaceId: bob.namespaceId } })).status()).toBe(403)

  // Alice's /my/packages lists her package; Bob's does not
  const aliceList = await request.get(`${REGISTRY}/api/v1/my/packages`, { headers: { Authorization: `Bearer ${alice.accessToken}` } })
  expect(aliceList.status()).toBe(200)
  expect((await aliceList.json() as Array<{ name: string }>).some((p) => p.name === pkgName)).toBe(true)

  const bobList = await request.get(`${REGISTRY}/api/v1/my/packages`, { headers: bobHeaders })
  expect(bobList.status()).toBe(200)
  expect((await bobList.json() as Array<{ name: string }>).some((p) => p.name === pkgName)).toBe(false)
})
