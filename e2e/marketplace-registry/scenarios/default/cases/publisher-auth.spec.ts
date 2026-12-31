import { randomBytes } from 'node:crypto'
import { test, expect, type APIRequestContext } from '@playwright/test'
import { REGISTRY } from '@kb-labs/e2e-shared/urls.js'
import { createMachineIdentity, createScopedIdentity } from '../../../fixtures/identity.js'
import { createTestTarball } from '../../../fixtures/create-test-tarball.js'

function uniqueHandle(prefix = 'p02'): string {
  return `${prefix}-${randomBytes(4).toString('hex')}`
}

async function publishAttempt(
  request: APIRequestContext,
  token: string,
  handle: string,
  pkgName: string,
) {
  const tarball = createTestTarball(
    { name: pkgName, version: '1.0.0', description: 'P0.2 auth test' },
    { identity: `@${handle}/${pkgName}` },
  )
  return request.post(`${REGISTRY}/api/v1/packages/publish`, {
    headers: { Authorization: `Bearer ${token}`, 'X-Author-Handle': handle },
    multipart: {
      tarball: { name: `${pkgName}-1.0.0.tgz`, mimeType: 'application/octet-stream', buffer: tarball },
      meta: JSON.stringify({
        meta: { name: pkgName, version: '1.0.0', identity: `@${handle}/${pkgName}` },
        visibility: 'public',
        primaryKind: 'plugin',
      }),
    },
  })
}

test('P0.2: registry-author scoped PAT publishes while machine, member, and restricted PAT fail 403 @S-026.10', async ({ request }) => {
  const handle = uniqueHandle('auth')
  const pkgName = `auth-pkg-${Date.now()}`

  // Machine token lacking registry:publish -> 403
  const machine = await createMachineIdentity()
  const machineRes = await publishAttempt(request, machine.accessToken, handle, pkgName)
  expect(machineRes.status()).toBe(403)

  // Non-publisher human account (org-member) -> 403
  const member = await createScopedIdentity({
    orgRoleIds: ['org-member'],
    allowedPermissions: null,
    prefix: 'member',
  })
  const memberRes = await publishAttempt(request, member.accessToken, handle, pkgName)
  expect(memberRes.status()).toBe(403)

  // Broad org-admin user legitimately holding both registry:publish and projects:read,
  // issued a PAT restricted solely to projects:read -> Registry must reject 403.
  const restricted = await createScopedIdentity({
    orgRoleIds: ['org-admin'],
    allowedPermissions: ['projects:read'],
    prefix: 'restricted',
  })
  const restrictedRes = await publishAttempt(request, restricted.accessToken, handle, pkgName)
  expect(restrictedRes.status()).toBe(403)

  // Rejected attempts must leave no persisted package behind
  const absentRes = await request.get(`${REGISTRY}/api/v1/packages/${handle}/${pkgName}`)
  expect(absentRes.status()).toBe(404)

  // Proper registry-author with registry:publish PAT -> 201
  const author = await createScopedIdentity({
    orgRoleIds: ['registry-author'],
    allowedPermissions: ['registry:publish'],
    prefix: 'author',
  })
  const okRes = await publishAttempt(request, author.accessToken, handle, pkgName)
  expect(okRes.status()).toBe(201)
})
