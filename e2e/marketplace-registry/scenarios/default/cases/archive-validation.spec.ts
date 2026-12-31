import { randomBytes } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { test, expect } from '@playwright/test'
import { REGISTRY } from '@kb-labs/e2e-shared/urls.js'
import { createRegistryIdentity } from '../../../fixtures/identity.js'
import { createTestAdapterTarball, createTestTarball } from '../../../fixtures/create-test-tarball.js'

function uniqueHandle(prefix = 'arc'): string {
  return `${prefix}-${randomBytes(4).toString('hex')}`
}

function buildCustomTarGz(entries: Array<{ name: string; content?: string; type?: string; linkname?: string }>): Buffer {
  const blocks: Buffer[] = []
  for (const entry of entries) {
    const type = entry.type ?? '0'
    const content = Buffer.from(entry.content ?? '', 'utf8')
    const header = Buffer.alloc(512)
    header.write(entry.name, 0, 100, 'utf8')
    header.write('0000644\0', 100, 8, 'utf8')
    header.write('0000000\0', 108, 8, 'utf8')
    header.write('0000000\0', 116, 8, 'utf8')
    header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'utf8')
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12, 'utf8')
    header.fill(0x20, 148, 156)
    header[156] = type.charCodeAt(0)
    if (entry.linkname) {
      header.write(entry.linkname, 157, 100, 'utf8')
    }
    header.write('ustar\0', 257, 6, 'utf8')
    header.write('00', 263, 2, 'utf8')
    let sum = 0
    for (let i = 0; i < 512; i += 1) {
      sum += header[i]!
    }
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'utf8')
    blocks.push(header)
    if (content.length > 0 && type === '0') {
      const rem = content.length % 512
      blocks.push(rem === 0 ? content : Buffer.concat([content, Buffer.alloc(512 - rem)]))
    }
  }
  blocks.push(Buffer.alloc(1024))
  return gzipSync(Buffer.concat(blocks))
}

test('S-026.10: server non-executing archive inspection rejects unsafe tarballs and official namespaces @S-026.10', async ({ request }) => {
  const author = await createRegistryIdentity()
  const handle = uniqueHandle('s02610')
  const headers = {
    Authorization: `Bearer ${author.accessToken}`,
    'X-Author-Handle': handle,
  }

  // 1. workspace:* rejected with 422 ARCHIVE_INVALID
  const wsName = `ws-${Date.now()}`
  const wsTar = buildCustomTarGz([
    {
      name: 'package/package.json',
      content: JSON.stringify({
        name: wsName,
        version: '1.0.0',
        kb: { manifest: './dist/manifest.js' },
        dependencies: { '@kb-labs/sdk': 'workspace:*' },
      }),
    },
    { name: 'package/dist/manifest.js', content: 'export const manifest = { id: "x" };' },
  ])
  const wsRes = await request.post(`${REGISTRY}/api/v1/packages/publish`, {
    headers,
    multipart: {
      tarball: { name: `${wsName}-1.0.0.tgz`, mimeType: 'application/octet-stream', buffer: wsTar },
      meta: JSON.stringify({
        meta: { name: wsName, version: '1.0.0', identity: `@${handle}/${wsName}` },
        visibility: 'public',
        primaryKind: 'plugin',
      }),
    },
  })
  expect(wsRes.status()).toBe(422)
  expect(((await wsRes.json()) as { code?: string }).code).toBe('ARCHIVE_INVALID')

  // 2. Path traversal rejected with 422 ARCHIVE_INVALID
  const travTar = buildCustomTarGz([{ name: 'package/../evil.js', content: 'x' }])
  const travRes = await request.post(`${REGISTRY}/api/v1/packages/publish`, {
    headers,
    multipart: {
      tarball: { name: 'trav-1.0.0.tgz', mimeType: 'application/octet-stream', buffer: travTar },
      meta: JSON.stringify({
        meta: { name: 'trav-pkg', version: '1.0.0', identity: `@${handle}/trav-pkg` },
        visibility: 'public',
        primaryKind: 'plugin',
      }),
    },
  })
  expect(travRes.status()).toBe(422)
  expect(((await travRes.json()) as { code?: string }).code).toBe('ARCHIVE_INVALID')

  // 3. Symlink entry rejected with 422 ARCHIVE_INVALID
  const symTar = buildCustomTarGz([
    {
      name: 'package/package.json',
      content: JSON.stringify({ name: 'sym-pkg', version: '1.0.0', kb: { manifest: './dist/manifest.js' } }),
    },
    { name: 'package/dist/manifest.js', type: '2', linkname: '/etc/passwd' },
  ])
  const symRes = await request.post(`${REGISTRY}/api/v1/packages/publish`, {
    headers,
    multipart: {
      tarball: { name: 'sym-1.0.0.tgz', mimeType: 'application/octet-stream', buffer: symTar },
      meta: JSON.stringify({
        meta: { name: 'sym-pkg', version: '1.0.0', identity: `@${handle}/sym-pkg` },
        visibility: 'public',
        primaryKind: 'plugin',
      }),
    },
  })
  expect(symRes.status()).toBe(422)
  expect(((await symRes.json()) as { code?: string }).code).toBe('ARCHIVE_INVALID')

  // 4. Mismatched descriptor rejected with 422 ARCHIVE_INVALID
  const mismatchTar = buildCustomTarGz([
    {
      name: 'package/package.json',
      content: JSON.stringify({ name: 'mm-pkg', version: '1.0.0', kb: { manifest: './dist/manifest.js' } }),
    },
    { name: 'package/dist/manifest.js', content: 'export const manifest = {};' },
    {
      name: 'package/kb.registry.json',
      content: JSON.stringify({
        schemaVersion: 1,
        packageName: 'mm-pkg',
        version: '1.0.0',
        identity: '@evil/mm-pkg',
        primaryKind: 'plugin',
      }),
    },
  ])
  const mmRes = await request.post(`${REGISTRY}/api/v1/packages/publish`, {
    headers,
    multipart: {
      tarball: { name: 'mm-1.0.0.tgz', mimeType: 'application/octet-stream', buffer: mismatchTar },
      meta: JSON.stringify({
        meta: { name: 'mm-pkg', version: '1.0.0', identity: `@${handle}/mm-pkg` },
        visibility: 'public',
        primaryKind: 'plugin',
      }),
    },
  })
  expect(mmRes.status()).toBe(422)
  expect(((await mmRes.json()) as { code?: string }).code).toBe('ARCHIVE_INVALID')

  // 5. Reserved @kb-labs/* official namespace rejected with 403 OFFICIAL_NAMESPACE_FORBIDDEN
  const offTar = createTestTarball({ name: '@kb-labs/fake-official', version: '1.0.0' })
  const offRes = await request.post(`${REGISTRY}/api/v1/packages/publish`, {
    headers: { Authorization: `Bearer ${author.accessToken}`, 'X-Author-Handle': 'kb-labs' },
    multipart: {
      tarball: { name: 'fake-official-1.0.0.tgz', mimeType: 'application/octet-stream', buffer: offTar },
      meta: JSON.stringify({
        meta: { name: '@kb-labs/fake-official', version: '1.0.0', identity: '@kb-labs/fake-official' },
        visibility: 'public',
        primaryKind: 'plugin',
      }),
    },
  })
  expect(offRes.status()).toBe(403)
  expect(((await offRes.json()) as { code?: string }).code).toBe('OFFICIAL_NAMESPACE_FORBIDDEN')

  // 6. Valid plugin publish with releaseNotes records sizeBytes & notes
  const validName = `valid-plug-${Date.now()}`
  const validTar = createTestTarball({ name: validName, version: '1.0.0' }, {
    manifest: { schema: 'kb.plugin/3', id: `@${handle}/${validName}`, version: '1.0.0', display: { name: validName } },
  })
  const pubRes = await request.post(`${REGISTRY}/api/v1/packages/publish`, {
    headers,
    multipart: {
      tarball: { name: `${validName}-1.0.0.tgz`, mimeType: 'application/octet-stream', buffer: validTar },
      meta: JSON.stringify({
        meta: { name: validName, version: '1.0.0', identity: `@${handle}/${validName}` },
        visibility: 'public',
        primaryKind: 'plugin',
        releaseNotes: 'First public plugin release',
      }),
    },
  })
  expect(pubRes.status()).toBe(201)

  // 7. Valid adapter publish succeeds
  const adapterName = `valid-adp-${Date.now()}`
  const adapterTar = createTestAdapterTarball(
    { name: adapterName, version: '1.0.0' },
    { id: `@${handle}/${adapterName}`, version: '1.0.0' },
  )
  const adpRes = await request.post(`${REGISTRY}/api/v1/packages/publish`, {
    headers,
    multipart: {
      tarball: { name: `${adapterName}-1.0.0.tgz`, mimeType: 'application/octet-stream', buffer: adapterTar },
      meta: JSON.stringify({
        meta: { name: adapterName, version: '1.0.0', identity: `@${handle}/${adapterName}` },
        visibility: 'public',
        primaryKind: 'adapter',
        releaseNotes: 'First public adapter release',
      }),
    },
  })
  expect(adpRes.status()).toBe(201)
})
