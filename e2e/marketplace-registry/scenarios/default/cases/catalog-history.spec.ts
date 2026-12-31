import { randomBytes } from 'node:crypto'
import { test, expect, type APIRequestContext } from '@playwright/test'
import { REGISTRY } from '@kb-labs/e2e-shared/urls.js'
import { createRegistryIdentity } from '../../../fixtures/identity.js'
import { createTestTarball } from '../../../fixtures/create-test-tarball.js'

function uniqueHandle(prefix = 'hist'): string {
  return `${prefix}-${randomBytes(4).toString('hex')}`
}

async function publishVersion(
  request: APIRequestContext,
  token: string,
  handle: string,
  name: string,
  version: string,
  opts: {
    visibility: 'public' | 'private'
    channel: 'stable' | 'canary' | 'candidate'
    releaseNotes?: string
  },
) {
  const identity = `@${handle}/${name}`
  const tarball = createTestTarball(
    { name, version, description: `${name} ${version}` },
    {
      manifest: {
        schema: 'kb.plugin/3',
        id: identity,
        version,
        display: { name, description: `${name} ${version}` },
      },
    },
  )
  const res = await request.post(`${REGISTRY}/api/v1/packages/publish`, {
    headers: { Authorization: `Bearer ${token}`, 'X-Author-Handle': handle },
    multipart: {
      tarball: { name: `${name}-${version}.tgz`, mimeType: 'application/octet-stream', buffer: tarball },
      meta: JSON.stringify({
        meta: { name, version, identity, description: `${name} ${version}` },
        primaryKind: 'plugin',
        visibility: opts.visibility,
        channel: opts.channel,
        ...(opts.releaseNotes ? { releaseNotes: opts.releaseNotes } : {}),
      }),
    },
  })
  expect(res.status(), `publish ${version}`).toBe(201)
  return { tarballSize: tarball.length }
}

test('H5: /versions returns visibility-filtered, semver-sorted history with stableVersion distinct from max SemVer @S-478.3', async ({ request }) => {
  const owner = await createRegistryIdentity()
  const guest = await createRegistryIdentity()
  const handle = uniqueHandle()
  const name = `history-${Date.now()}`

  const ownerAuth = { Authorization: `Bearer ${owner.accessToken}` }
  const guestAuth = { Authorization: `Bearer ${guest.accessToken}` }

  const v1 = await publishVersion(request, owner.accessToken, handle, name, '1.0.0', {
    visibility: 'public',
    channel: 'stable',
    releaseNotes: 'Initial stable release',
  })
  await publishVersion(request, owner.accessToken, handle, name, '1.5.0', {
    visibility: 'private',
    channel: 'candidate',
    releaseNotes: 'Private candidate notes',
  })
  await publishVersion(request, owner.accessToken, handle, name, '2.0.0-canary.1', {
    visibility: 'public',
    channel: 'canary',
    releaseNotes: 'Public canary preview',
  })

  const path = `${REGISTRY}/api/v1/packages/${handle}/${name}`

  // Public caller sees only public versions, sorted descending by SemVer, with stableVersion === 1.0.0
  const publicHistoryRes = await request.get(`${path}/versions`, { headers: guestAuth })
  expect(publicHistoryRes.status()).toBe(200)
  const publicHistory = await publicHistoryRes.json() as {
    stableVersion?: string
    channels: Record<string, { version: string }>
    deprecated: boolean
    versions: Array<{
      version: string
      channel?: string
      sizeBytes?: number
      releaseNotes?: string
      integrity: string
      publishedAt: string
      signatureStatus?: string
    }>
  }

  expect(publicHistory.stableVersion).toBe('1.0.0')
  expect(publicHistory.channels.stable?.version).toBe('1.0.0')
  expect(publicHistory.channels.canary?.version).toBe('2.0.0-canary.1')
  expect(publicHistory.channels.candidate).toBeUndefined()
  expect(publicHistory.deprecated).toBe(false)
  expect(publicHistory.versions.map((v) => v.version)).toEqual(['2.0.0-canary.1', '1.0.0'])

  const stableEntry = publicHistory.versions.find((v) => v.version === '1.0.0')
  expect(stableEntry).toMatchObject({
    channel: 'stable',
    releaseNotes: 'Initial stable release',
    signatureStatus: 'unsigned',
  })
  expect(stableEntry?.sizeBytes).toBeGreaterThanOrEqual(v1.tarballSize)
  expect(stableEntry?.integrity).toMatch(/^sha(256|512)-/)

  // Owner sees private candidate version as well
  const ownerHistoryRes = await request.get(`${path}/versions`, { headers: ownerAuth })
  expect(ownerHistoryRes.status()).toBe(200)
  const ownerHistory = await ownerHistoryRes.json() as { versions: Array<{ version: string }> }
  expect(ownerHistory.versions.map((v) => v.version)).toEqual(['2.0.0-canary.1', '1.5.0', '1.0.0'])

  // Yank the explicit stable version -> stableVersion becomes undefined (never jumps to canary)
  const yankRes = await request.post(`${path}/1.0.0/yank`, {
    headers: ownerAuth,
    data: { reason: 'Regression found in 1.0.0' },
  })
  expect(yankRes.status()).toBe(204)

  const afterYankRes = await request.get(`${path}/versions`)
  expect(afterYankRes.status()).toBe(200)
  const afterYank = await afterYankRes.json() as {
    stableVersion?: string
    versions: Array<{ version: string; yanked?: boolean; yankReason?: string }>
  }
  expect(afterYank.stableVersion).toBeUndefined()
  expect(afterYank.versions.find((v) => v.version === '1.0.0')).toMatchObject({
    yanked: true,
    yankReason: 'Regression found in 1.0.0',
  })
})
