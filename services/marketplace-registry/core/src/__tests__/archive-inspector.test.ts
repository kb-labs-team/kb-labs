import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { InMemoryCache, InMemoryStorage } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import type { PublishRequest } from '@kb-labs/marketplace-registry-contracts';
import { inspectRegistryArchive } from '../archive-inspector.js';
import { RegistryService } from '../registry-service.js';
import { buildRawTar, buildTarGz, makeValidTarballForPublish } from './test-tarball-helper.js';

function baseReq(overrides: Partial<PublishRequest> = {}): PublishRequest {
  return {
    visibility: 'public',
    primaryKind: 'plugin',
    meta: {
      name: 'demo-plugin',
      version: '1.0.0',
      identity: '@alice/demo-plugin',
      description: 'Demo plugin',
    },
    ...overrides,
  };
}

describe('inspectRegistryArchive (P0.4 bounded, non-executing)', () => {
  it('accepts valid plugin and adapter tarballs', async () => {
    const pluginReq = baseReq();
    const pluginTar = makeValidTarballForPublish(pluginReq);
    const pluginInspected = await inspectRegistryArchive(pluginTar, pluginReq);
    expect(pluginInspected.rootPrefix).toBe('package');
    expect(pluginInspected.files).toEqual(
      expect.arrayContaining(['package.json', 'dist/manifest.js', 'kb.registry.json']),
    );
    expect(pluginInspected.descriptor).toMatchObject({
      schemaVersion: 1,
      identity: '@alice/demo-plugin',
      primaryKind: 'plugin',
    });

    const adapterReq = baseReq({
      primaryKind: 'adapter',
      meta: { name: 'demo-llm', version: '1.0.0', identity: '@alice/demo-llm' },
    });
    const adapterTar = makeValidTarballForPublish(adapterReq);
    const adapterInspected = await inspectRegistryArchive(adapterTar, adapterReq);
    expect(adapterInspected.descriptor).toMatchObject({
      identity: '@alice/demo-llm',
      primaryKind: 'adapter',
    });
  });

  it('never executes publisher JavaScript during inspection (canary proof)', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-archive-canary-'));
    const canaryPath = path.join(tmpDir, 'should-never-exist.txt');
    try {
      const req = baseReq();
      const maliciousManifest = `
        import fs from 'node:fs';
        fs.writeFileSync(${JSON.stringify(canaryPath)}, 'pwned');
        export const manifest = { id: '@alice/demo-plugin', version: '1.0.0' };
      `;
      const tar = buildTarGz([
        {
          name: 'package/package.json',
          content: JSON.stringify({
            name: 'demo-plugin',
            version: '1.0.0',
            type: 'module',
            kb: { manifest: './dist/manifest.js' },
          }),
        },
        { name: 'package/dist/manifest.js', content: maliciousManifest },
        {
          name: 'package/kb.registry.json',
          content: JSON.stringify({
            schemaVersion: 1,
            packageName: 'demo-plugin',
            version: '1.0.0',
            identity: '@alice/demo-plugin',
            primaryKind: 'plugin',
          }),
        },
      ]);

      const inspected = await inspectRegistryArchive(tar, req);
      expect(inspected.descriptor?.identity).toBe('@alice/demo-plugin');
      await expect(fs.access(canaryPath)).rejects.toThrow();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects corrupt gzip, truncated tar, symlinks, hardlinks, traversal, absolute, and duplicate paths', async () => {
    const req = baseReq();

    await expect(inspectRegistryArchive(Buffer.from('not-gzip'), req)).rejects.toMatchObject({
      code: 'ARCHIVE_INVALID',
      statusCode: 422,
    });

    const truncated = gzipSync(buildRawTar([
      { name: 'package/package.json', content: JSON.stringify({ name: 'demo-plugin', version: '1.0.0', kb: { manifest: './dist/manifest.js' } }) },
    ], { omitEof: true }));
    await expect(inspectRegistryArchive(truncated, req)).rejects.toMatchObject({ code: 'ARCHIVE_INVALID' });

    const symlinkTar = buildTarGz([
      { name: 'package/package.json', content: JSON.stringify({ name: 'demo-plugin', version: '1.0.0', kb: { manifest: './dist/manifest.js' } }) },
      { name: 'package/dist/manifest.js', type: '2', linkname: '/etc/passwd' },
    ]);
    await expect(inspectRegistryArchive(symlinkTar, req)).rejects.toMatchObject({ code: 'ARCHIVE_INVALID' });

    const hardlinkTar = buildTarGz([
      { name: 'package/package.json', content: JSON.stringify({ name: 'demo-plugin', version: '1.0.0', kb: { manifest: './dist/manifest.js' } }) },
      { name: 'package/dist/manifest.js', type: '1', linkname: 'package/package.json' },
    ]);
    await expect(inspectRegistryArchive(hardlinkTar, req)).rejects.toMatchObject({ code: 'ARCHIVE_INVALID' });

    const traversalTar = buildTarGz([
      { name: 'package/../escape.js', content: 'x' },
    ]);
    await expect(inspectRegistryArchive(traversalTar, req)).rejects.toMatchObject({ code: 'ARCHIVE_INVALID' });

    const absTar = buildTarGz([
      { name: '/etc/evil.js', content: 'x' },
    ]);
    await expect(inspectRegistryArchive(absTar, req)).rejects.toMatchObject({ code: 'ARCHIVE_INVALID' });

    const dupTar = buildTarGz([
      { name: 'package/package.json', content: JSON.stringify({ name: 'demo-plugin', version: '1.0.0', kb: { manifest: './dist/manifest.js' } }) },
      { name: 'package/dist/manifest.js', content: 'export const manifest = {};' },
      { name: 'package/dist/MANIFEST.JS', content: 'export const manifest = {};' },
    ]);
    await expect(inspectRegistryArchive(dupTar, req)).rejects.toMatchObject({ code: 'ARCHIVE_INVALID' });
  });

  it('aborts zip-bombs exceeding maxUncompressedBytes and enforces entry count limits', async () => {
    const req = baseReq();
    const bigPayload = Buffer.alloc(128 * 1024, 0x41);
    const bomb = buildTarGz([
      { name: 'package/package.json', content: JSON.stringify({ name: 'demo-plugin', version: '1.0.0', kb: { manifest: './dist/manifest.js' } }) },
      { name: 'package/dist/manifest.js', content: bigPayload },
    ]);

    await expect(
      inspectRegistryArchive(bomb, req, { limits: { maxUncompressedBytes: 32 * 1024 } }),
    ).rejects.toMatchObject({ code: 'ARCHIVE_INVALID' });

    await expect(
      inspectRegistryArchive(bomb, req, { limits: { maxEntries: 1 } }),
    ).rejects.toMatchObject({ code: 'ARCHIVE_INVALID' });
  });

  it('rejects unresolved workspace:/link:/file: deps, missing entrypoints, and descriptor mismatches', async () => {
    const req = baseReq();

    for (const spec of ['workspace:*', 'link:../local', 'file:../tar.tgz']) {
      const tar = buildTarGz([
        {
          name: 'package/package.json',
          content: JSON.stringify({
            name: 'demo-plugin',
            version: '1.0.0',
            kb: { manifest: './dist/manifest.js' },
            dependencies: { '@kb-labs/sdk': spec },
          }),
        },
        { name: 'package/dist/manifest.js', content: 'export const manifest = {};' },
      ]);
      await expect(inspectRegistryArchive(tar, req)).rejects.toMatchObject({ code: 'ARCHIVE_INVALID' });
    }

    const missingEntry = buildTarGz([
      {
        name: 'package/package.json',
        content: JSON.stringify({
          name: 'demo-plugin',
          version: '1.0.0',
          kb: { manifest: './dist/missing.js' },
        }),
      },
    ]);
    await expect(inspectRegistryArchive(missingEntry, req)).rejects.toMatchObject({ code: 'ARCHIVE_INVALID' });

    const mismatchDesc = buildTarGz([
      {
        name: 'package/package.json',
        content: JSON.stringify({
          name: 'demo-plugin',
          version: '1.0.0',
          kb: { manifest: './dist/manifest.js' },
        }),
      },
      { name: 'package/dist/manifest.js', content: 'export const manifest = {};' },
      {
        name: 'package/kb.registry.json',
        content: JSON.stringify({
          schemaVersion: 1,
          packageName: 'demo-plugin',
          version: '1.0.0',
          identity: '@evil/spoofed',
          primaryKind: 'plugin',
        }),
      },
    ]);
    await expect(inspectRegistryArchive(mismatchDesc, req)).rejects.toMatchObject({ code: 'ARCHIVE_INVALID' });
  });

  it('writes zero blobs or handle claims on rejected publish and stores sizeBytes and releaseNotes', async () => {
    const storage = new InMemoryStorage();
    const cache = new InMemoryCache();
    const svc = new RegistryService({
      storage,
      cache,
      logger: new NoOpLogger(),
      baseUrl: 'https://registry.test',
    });

    const badReq = baseReq();
    const badTar = buildTarGz([
      {
        name: 'package/package.json',
        content: JSON.stringify({
          name: 'demo-plugin',
          version: '1.0.0',
          kb: { manifest: './dist/manifest.js' },
          dependencies: { '@kb-labs/sdk': 'workspace:*' },
        }),
      },
      { name: 'package/dist/manifest.js', content: 'export const manifest = {};' },
    ]);

    await expect(svc.publish(badTar, badReq, 'alice', 'user:t1:alice')).rejects.toMatchObject({
      code: 'ARCHIVE_INVALID',
      statusCode: 422,
    });
    expect(await storage.list('marketplace-registry/')).toEqual([]);

    // Valid v1 stores sizeBytes & releaseNotes
    const v1Req = baseReq({ releaseNotes: 'Initial public release' });
    const v1Tar = makeValidTarballForPublish(v1Req);
    await svc.publish(v1Tar, v1Req, 'alice', 'user:t1:alice');
    const entry = await svc.getEntry('alice', 'demo-plugin');
    expect(entry?.versions[0]?.sizeBytes).toBe(v1Tar.length);
    expect(entry?.versions[0]?.releaseNotes).toBe('Initial public release');

    // v2 with mismatched kb.registry.json descriptor fails closed without mutating v1
    const v2Req = baseReq({
      meta: { name: 'demo-plugin', version: '2.0.0', identity: '@alice/demo-plugin' },
    });
    const mismatchedV2Tar = buildTarGz([
      {
        name: 'package/package.json',
        content: JSON.stringify({
          name: 'demo-plugin',
          version: '2.0.0',
          kb: { manifest: './dist/manifest.js' },
        }),
      },
      { name: 'package/dist/manifest.js', content: 'export const manifest = {};' },
      {
        name: 'package/kb.registry.json',
        content: JSON.stringify({
          schemaVersion: 1,
          packageName: 'demo-plugin',
          version: '2.0.0',
          identity: '@alice/spoofed-id',
          primaryKind: 'plugin',
        }),
      },
    ]);
    await expect(
      svc.publish(mismatchedV2Tar, v2Req, 'alice', 'user:t1:alice'),
    ).rejects.toMatchObject({ code: 'ARCHIVE_INVALID', statusCode: 422 });
    expect((await svc.getEntry('alice', 'demo-plugin'))?.versions).toHaveLength(1);
  });
});

describe('RegistryService Layer 1 anti-spam, quotas, rate limits & kill-switch', () => {
  it('enforces community compressed limit (15 MB) while allowing authorized official uploads up to 50 MB', async () => {
    const svc = new RegistryService({
      storage: new InMemoryStorage(),
      cache: new InMemoryCache(),
      logger: new NoOpLogger(),
      baseUrl: 'https://registry.test',
      officialPublisherNamespaces: ['ns-official'],
      limits: {
        maxTarballBytes: 2 * 1024,
        maxOfficialTarballBytes: 10 * 1024,
      },
    });
    const req = baseReq();
    const incompressible = randomBytes(4 * 1024);
    const bigCommunityTar = makeValidTarballForPublish(req, [
      { name: 'package/dist/blob.bin', content: incompressible },
    ]);
    expect(bigCommunityTar.length).toBeGreaterThan(2 * 1024);
    expect(bigCommunityTar.length).toBeLessThan(10 * 1024);

    await expect(svc.publish(bigCommunityTar, req, 'alice', 'user:t1:alice')).rejects.toMatchObject({
      code: 'TARBALL_TOO_LARGE',
      statusCode: 422,
    });

    const officialReq = baseReq({
      meta: { name: 'official-pkg', version: '1.0.0', identity: '@kb-labs/official-pkg' },
    });
    const officialTar = makeValidTarballForPublish(officialReq, [
      { name: 'package/dist/blob.bin', content: incompressible },
    ]);
    await expect(svc.publish(officialTar, officialReq, 'kb-labs', 'ns-official')).resolves.toMatchObject({
      handle: 'kb-labs',
      name: 'official-pkg',
    });
  });

  it('enforces maxPackagesPerAuthor, maxVersionsPerPackage, maxTotalBytesPerAuthor, and maxTotalRegistryBytes with zero blobs on reject', async () => {
    const storage = new InMemoryStorage();
    const svc = new RegistryService({
      storage,
      cache: new InMemoryCache(),
      logger: new NoOpLogger(),
      baseUrl: 'https://registry.test',
      limits: {
        maxPackagesPerAuthor: 2,
        maxVersionsPerPackage: 2,
        maxTotalBytesPerAuthor: 100_000,
        maxTotalRegistryBytes: 200_000,
      },
    });

    const p1v1 = baseReq({ meta: { name: 'pkg-1', version: '1.0.0', identity: '@alice/pkg-1' } });
    const p1v2 = baseReq({ meta: { name: 'pkg-1', version: '1.1.0', identity: '@alice/pkg-1' } });
    const p1v3 = baseReq({ meta: { name: 'pkg-1', version: '1.2.0', identity: '@alice/pkg-1' } });
    const p2v1 = baseReq({ meta: { name: 'pkg-2', version: '1.0.0', identity: '@alice/pkg-2' } });
    const p3v1 = baseReq({ meta: { name: 'pkg-3', version: '1.0.0', identity: '@alice/pkg-3' } });

    await svc.publish(makeValidTarballForPublish(p1v1), p1v1, 'alice', 'user:t1:alice');
    await svc.publish(makeValidTarballForPublish(p1v2), p1v2, 'alice', 'user:t1:alice');
    await expect(svc.publish(makeValidTarballForPublish(p1v3), p1v3, 'alice', 'user:t1:alice')).rejects.toMatchObject({
      code: 'QUOTA_EXCEEDED',
      statusCode: 422,
    });
    expect((await svc.getEntry('alice', 'pkg-1'))?.versions).toHaveLength(2);

    await svc.publish(makeValidTarballForPublish(p2v1), p2v1, 'alice', 'user:t1:alice');
    await expect(svc.publish(makeValidTarballForPublish(p3v1), p3v1, 'alice', 'user:t1:alice')).rejects.toMatchObject({
      code: 'QUOTA_EXCEEDED',
      statusCode: 422,
    });
    expect(await svc.getEntry('alice', 'pkg-3')).toBeNull();

    // Per-author byte quota
    const smallAuthorSvc = new RegistryService({
      storage: new InMemoryStorage(),
      cache: new InMemoryCache(),
      logger: new NoOpLogger(),
      baseUrl: 'https://registry.test',
      limits: { maxTotalBytesPerAuthor: 200 },
    });
    const tooBigForAuthor = baseReq();
    await expect(
      smallAuthorSvc.publish(makeValidTarballForPublish(tooBigForAuthor), tooBigForAuthor, 'alice', 'user:t1:alice'),
    ).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED', statusCode: 422 });

    // Global community capacity cap
    const fullStorage = new InMemoryStorage();
    const fullSvc = new RegistryService({
      storage: fullStorage,
      cache: new InMemoryCache(),
      logger: new NoOpLogger(),
      baseUrl: 'https://registry.test',
      limits: { maxTotalRegistryBytes: 200 },
    });
    const tooBigGlobal = baseReq();
    await expect(
      fullSvc.publish(makeValidTarballForPublish(tooBigGlobal), tooBigGlobal, 'bob', 'user:t1:bob'),
    ).rejects.toMatchObject({ code: 'REGISTRY_CAPACITY_EXCEEDED', statusCode: 507 });
    expect(await fullStorage.list('marketplace-registry/')).toEqual([]);
  });

  it('enforces hourly/daily/global publish rate limits and exempts official publishers', async () => {
    const svc = new RegistryService({
      storage: new InMemoryStorage(),
      cache: new InMemoryCache(),
      logger: new NoOpLogger(),
      baseUrl: 'https://registry.test',
      officialPublisherNamespaces: ['ns-official'],
      limits: {
        maxPublishesPerAuthorPerHour: 2,
        maxPublishesPerAuthorPerDay: 3,
        maxGlobalPublishesPerHour: 4,
      },
    });

    const mk = (name: string, version = '1.0.0', identity = `@alice/${name}`) =>
      baseReq({ meta: { name, version, identity } });

    await svc.publish(makeValidTarballForPublish(mk('r-1')), mk('r-1'), 'alice', 'user:t1:alice');
    await svc.publish(makeValidTarballForPublish(mk('r-2')), mk('r-2'), 'alice', 'user:t1:alice');
    const err = await svc.publish(makeValidTarballForPublish(mk('r-3')), mk('r-3'), 'alice', 'user:t1:alice').catch(e => e);
    expect(err).toMatchObject({ code: 'RATE_LIMITED', statusCode: 429 });
    expect(typeof err.retryAfter).toBe('number');
    expect(err.retryAfter).toBeGreaterThanOrEqual(1);

    // Official publisher is exempt even when community limits are exhausted
    for (let i = 1; i <= 3; i += 1) {
      const offReq = mk(`off-${i}`, '1.0.0', `@kb-labs/off-${i}`);
      await expect(
        svc.publish(makeValidTarballForPublish(offReq), offReq, 'kb-labs', 'ns-official'),
      ).resolves.toMatchObject({ name: `off-${i}` });
    }

    // Separate community author hits global hourly cap (alice used 2, bob gets 2, carol rejected)
    const bob1 = mk('b-1', '1.0.0', '@bob/b-1');
    const bob2 = mk('b-2', '1.0.0', '@bob/b-2');
    const carol1 = mk('c-1', '1.0.0', '@carol/c-1');
    await svc.publish(makeValidTarballForPublish(bob1), bob1, 'bob', 'user:t1:bob');
    await svc.publish(makeValidTarballForPublish(bob2), bob2, 'bob', 'user:t1:bob');
    await expect(
      svc.publish(makeValidTarballForPublish(carol1), carol1, 'carol', 'user:t1:carol'),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED', statusCode: 429 });
  });

  it('enforces daily publish cap per author when hourly cap is higher', async () => {
    const svc = new RegistryService({
      storage: new InMemoryStorage(),
      cache: new InMemoryCache(),
      logger: new NoOpLogger(),
      baseUrl: 'https://registry.test',
      limits: {
        maxPublishesPerAuthorPerHour: 10,
        maxPublishesPerAuthorPerDay: 2,
        maxGlobalPublishesPerHour: 100,
      },
    });
    const mk = (name: string) => baseReq({ meta: { name, version: '1.0.0', identity: `@alice/${name}` } });
    await svc.publish(makeValidTarballForPublish(mk('d-1')), mk('d-1'), 'alice', 'user:t1:alice');
    await svc.publish(makeValidTarballForPublish(mk('d-2')), mk('d-2'), 'alice', 'user:t1:alice');
    await expect(
      svc.publish(makeValidTarballForPublish(mk('d-3')), mk('d-3'), 'alice', 'user:t1:alice'),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED', statusCode: 429 });
  });

  it('blocks community publishes during kill-switch suspension while preserving downloads and official publishes', async () => {
    let suspended = false;
    const svc = new RegistryService({
      storage: new InMemoryStorage(),
      cache: new InMemoryCache(),
      logger: new NoOpLogger(),
      baseUrl: 'https://registry.test',
      officialPublisherNamespaces: ['ns-official'],
      limits: { publishSuspended: () => suspended },
    });

    const v1 = baseReq();
    const v1Tar = makeValidTarballForPublish(v1);
    await svc.publish(v1Tar, v1, 'alice', 'user:t1:alice');

    suspended = true;
    const v2 = baseReq({ meta: { name: 'demo-plugin', version: '2.0.0', identity: '@alice/demo-plugin' } });
    await expect(
      svc.publish(makeValidTarballForPublish(v2), v2, 'alice', 'user:t1:alice'),
    ).rejects.toMatchObject({ code: 'REGISTRY_PUBLISH_SUSPENDED', statusCode: 503 });

    // Downloads remain available during suspension
    expect((await svc.getTarball('alice', 'demo-plugin', '1.0.0')).tarball).toEqual(v1Tar);

    // Official publishes continue during community suspension
    const offReq = baseReq({ meta: { name: 'core-tool', version: '1.0.0', identity: '@kb-labs/core-tool' } });
    await expect(
      svc.publish(makeValidTarballForPublish(offReq), offReq, 'kb-labs', 'ns-official'),
    ).resolves.toMatchObject({ name: 'core-tool' });
  });

  it('accepts real pnpm-packed plugin and adapter archives with embedded kb.registry.json through inspectRegistryArchive and publish', async () => {
    const appendDescriptor = (tarGz: Buffer, descriptor: Record<string, unknown>): Buffer => {
      const tar = gunzipSync(tarGz);
      let offset = 0;
      while (offset + 512 <= tar.length) {
        const hdr = tar.subarray(offset, offset + 512);
        if (hdr.every((b) => b === 0)) {
          break;
        }
        const sizeRaw = hdr.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim();
        const size = sizeRaw ? Number.parseInt(sizeRaw, 8) : 0;
        offset += 512 + Math.ceil(size / 512) * 512;
      }
      const descBytes = Buffer.from(`${JSON.stringify(descriptor, null, 2)}\n`, 'utf8');
      const header = Buffer.alloc(512);
      Buffer.from('package/kb.registry.json', 'utf8').copy(header, 0);
      Buffer.from('0000644\0', 'utf8').copy(header, 100);
      Buffer.from('0000000\0', 'utf8').copy(header, 108);
      Buffer.from('0000000\0', 'utf8').copy(header, 116);
      Buffer.from(`${descBytes.length.toString(8).padStart(11, '0')}\0`, 'utf8').copy(header, 124);
      Buffer.from(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 'utf8').copy(header, 136);
      header.fill(0x20, 148, 156);
      header[156] = 0x30;
      Buffer.from('ustar\0', 'utf8').copy(header, 257);
      Buffer.from('00', 'utf8').copy(header, 263);
      let sum = 0;
      for (let i = 0; i < 512; i += 1) { sum += header[i]!; }
      Buffer.from(`${sum.toString(8).padStart(6, '0')}\0 `, 'utf8').copy(header, 148);
      const rem = descBytes.length % 512;
      const padded = rem === 0 ? descBytes : Buffer.concat([descBytes, Buffer.alloc(512 - rem)]);
      return gzipSync(Buffer.concat([tar.subarray(0, offset), header, padded, Buffer.alloc(1024)]));
    };

    const svc = new RegistryService({
      storage: new InMemoryStorage(),
      cache: new InMemoryCache(),
      logger: new NoOpLogger(),
      baseUrl: 'https://registry.test',
    });

    for (const kind of ['plugin', 'adapter'] as const) {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), `kb-real-pack-${kind}-`));
      const packOut = await fs.mkdtemp(path.join(os.tmpdir(), `kb-real-pack-out-${kind}-`));
      try {
        const pkgName = `real-${kind}`;
        const identity = `@alice/${pkgName}`;
        const pkgJson = {
          name: pkgName,
          version: '1.0.0',
          type: 'module',
          files: ['dist'],
          kb: kind === 'adapter'
            ? { adapter: { manifest: './dist/manifest.js' } }
            : { manifest: './dist/manifest.js' },
        };
        await fs.mkdir(path.join(dir, 'dist'), { recursive: true });
        await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify(pkgJson, null, 2), 'utf8');
        await fs.writeFile(
          path.join(dir, 'dist', 'manifest.js'),
          `export const manifest = ${JSON.stringify({ id: identity, version: '1.0.0' })};\n`,
          'utf8',
        );
        const out = execFileSync('pnpm', ['pack', '--pack-destination', packOut], { cwd: dir, encoding: 'utf8' });
        const packedLine = out.trim().split('\n').at(-1)!.trim();
        const packedPath = path.isAbsolute(packedLine) ? packedLine : path.join(packOut, packedLine);
        const descriptor = {
          schemaVersion: 1 as const,
          packageName: pkgName,
          version: '1.0.0',
          identity,
          primaryKind: kind,
        };
        const finalTar = appendDescriptor(await fs.readFile(packedPath), descriptor);
        const req = baseReq({
          primaryKind: kind,
          descriptor,
          meta: { name: pkgName, version: '1.0.0', identity },
        });
        const inspected = await inspectRegistryArchive(finalTar, req);
        expect(inspected.files).toEqual(expect.arrayContaining(['package.json', 'dist/manifest.js', 'kb.registry.json']));
        expect(inspected.descriptor).toEqual(descriptor);
        await expect(svc.publish(finalTar, req, 'alice', 'user:t1:alice')).resolves.toMatchObject({
          handle: 'alice',
          name: pkgName,
          version: '1.0.0',
        });
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
        await fs.rm(packOut, { recursive: true, force: true });
      }
    }
  });
});
