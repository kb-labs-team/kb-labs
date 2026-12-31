import { describe, it, expect } from 'vitest';
import { InMemoryCache, InMemoryStorage } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import type { PublishRequest } from '@kb-labs/marketplace-registry-contracts';
import { RegistryService } from '../registry-service.js';
import { makeValidTarballForPublish } from './test-tarball-helper.js';

const ALICE_PRINCIPAL = 'user:tenant-1:usr_alice';
const BOB_PRINCIPAL = 'user:tenant-1:usr_bob';

function makePublishReq(
  handle: string,
  name: string,
  version: string,
  visibility: 'public' | 'private' = 'public',
): PublishRequest {
  return {
    visibility,
    primaryKind: 'plugin',
    meta: {
      name,
      version,
      identity: `@${handle}/${name}`,
      description: `${name} v${version}`,
    },
  };
}

function tarballFor(req: PublishRequest, tag = 'v1'): Buffer {
  return makeValidTarballForPublish(req, [{ name: 'package/dist/index.js', content: `export const tag = ${JSON.stringify(tag)};\n` }]);
}

function makeService(storage: InMemoryStorage, cache: InMemoryCache): RegistryService {
  return new RegistryService({
    storage,
    cache,
    logger: new NoOpLogger(),
    baseUrl: 'https://registry.test',
  });
}

describe('RegistryPublisherPrincipal ownership isolation & migration (P0.1)', () => {
  // case: S-026.10
  it('strictly isolates two human publishers inside the same tenant across all mutations and private reads', async () => {
    const storage = new InMemoryStorage();
    const cache = new InMemoryCache();
    const svc = makeService(storage, cache);

    const reqSecret1 = makePublishReq('alice', 'secret-tool', '1.0.0', 'private');
    const reqPublic1 = makePublishReq('alice', 'public-tool', '1.0.0', 'public');
    const reqSecret11 = makePublishReq('alice', 'secret-tool', '1.1.0', 'private');
    const reqHijacked = makePublishReq('alice', 'hijacked', '1.0.0', 'public');
    await svc.publish(tarballFor(reqSecret1, 'v1'), reqSecret1, 'alice', ALICE_PRINCIPAL);
    await svc.publish(tarballFor(reqPublic1, 'v1'), reqPublic1, 'alice', ALICE_PRINCIPAL);

    // Same-tenant Bob cannot publish under Alice's handle
    await expect(
      svc.publish(tarballFor(reqSecret11, 'v2'), reqSecret11, 'alice', BOB_PRINCIPAL),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      svc.publish(tarballFor(reqHijacked, 'v1'), reqHijacked, 'alice', BOB_PRINCIPAL),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Bob's listByAuthor never includes Alice's packages
    expect(await svc.listByAuthor(BOB_PRINCIPAL)).toEqual([]);
    expect((await svc.listByAuthor(ALICE_PRINCIPAL)).map((p) => p.name).sort()).toEqual(['public-tool', 'secret-tool']);

    // Bob cannot read Alice's private package, tarball, or resolve it
    const privEntry = await svc.getEntry('alice', 'secret-tool');
    expect(privEntry).not.toBeNull();
    expect(svc.canAccess(privEntry!, BOB_PRINCIPAL, null, '1.0.0')).toBe(false);
    expect(svc.getVisibleEntry(privEntry!, BOB_PRINCIPAL, null)).toBeNull();
    await expect(
      svc.getTarball('alice', 'secret-tool', '1.0.0', { namespaceId: BOB_PRINCIPAL, shareToken: null }),
    ).rejects.toThrow();
    // resolveIdentity returns the match for exact qualified lookups so GET /api/v1/resolve
    // answers 403 (not 404), while canAccess remains strictly false for Bob.
    const bobResolution = await svc.resolveIdentity('@alice/secret-tool', BOB_PRINCIPAL);
    expect(bobResolution.status).toBe('found');
    if (bobResolution.status === 'found') {
      expect(svc.canAccess(privEntry!, BOB_PRINCIPAL, null, bobResolution.package.version)).toBe(false);
    }

    // Alice CAN read and resolve her own private package
    expect(svc.canAccess(privEntry!, ALICE_PRINCIPAL, null, '1.0.0')).toBe(true);
    expect((await svc.resolveIdentity('@alice/secret-tool', ALICE_PRINCIPAL)).status).toBe('found');

    // Bob cannot promote Alice's package channel; Alice can
    await expect(
      svc.promoteChannel('alice', 'public-tool', 'canary', { version: '1.0.0' }, BOB_PRINCIPAL, { callerPublisherId: BOB_PRINCIPAL }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      svc.promoteChannel('alice', 'public-tool', 'canary', { version: '1.0.0' }, ALICE_PRINCIPAL, { callerPublisherId: ALICE_PRINCIPAL }),
    ).resolves.toMatchObject({ handle: 'alice', name: 'public-tool', channel: 'canary', version: '1.0.0' });
  });

  // case: S-026.10
  it('claims handles atomically across separate service instances and persists ownership across restarts', async () => {
    const storage = new InMemoryStorage();
    const replicaA = makeService(storage, new InMemoryCache());
    const replicaB = makeService(storage, new InMemoryCache());

    const reqA = makePublishReq('alice', 'pkg-a', '1.0.0', 'public');
    const reqB = makePublishReq('alice', 'pkg-b', '1.0.0', 'public');
    const results = await Promise.allSettled([
      replicaA.publish(tarballFor(reqA, 'v1'), reqA, 'alice', ALICE_PRINCIPAL),
      replicaB.publish(tarballFor(reqB, 'v1'), reqB, 'alice', BOB_PRINCIPAL),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const winnerPkg = (fulfilled[0] as PromiseFulfilledResult<{ name: string }>).value.name;
    const winnerPrincipal = winnerPkg === 'pkg-a' ? ALICE_PRINCIPAL : BOB_PRINCIPAL;
    const loserPrincipal = winnerPkg === 'pkg-a' ? BOB_PRINCIPAL : ALICE_PRINCIPAL;

    // Persisted handle index exists
    const rawOwner = await storage.read('marketplace-registry/_handles/alice.json');
    expect(rawOwner).not.toBeNull();
    expect(JSON.parse(rawOwner!.toString('utf8'))).toMatchObject({
      handle: 'alice',
      publisherId: winnerPrincipal,
    });

    // Fresh RegistryService instance with cold cache honors persisted handle ownership
    const restarted = makeService(storage, new InMemoryCache());
    const reqC = makePublishReq('alice', 'pkg-c', '1.0.0', 'public');
    const reqD = makePublishReq('alice', 'pkg-d', '1.0.0', 'public');
    await expect(
      restarted.publish(tarballFor(reqC, 'v1'), reqC, 'alice', loserPrincipal),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      restarted.publish(tarballFor(reqD, 'v1'), reqD, 'alice', winnerPrincipal),
    ).resolves.toMatchObject({ handle: 'alice', name: 'pkg-d' });
  });

  // case: S-026.10
  it('migrates legacy tenant-owned packages and recovers from partial handle-index failure idempotently', async () => {
    const storage = new InMemoryStorage();
    const cache = new InMemoryCache();
    const svc = makeService(storage, cache);

    // Seed legacy package owned by raw tenantId
    const reqOld1 = makePublishReq('legacy-org', 'old-plugin', '1.0.0', 'private');
    await svc.publish(tarballFor(reqOld1, 'v1'), reqOld1, 'legacy-org', 'tenant-legacy');

    // Simulate crash right after meta.json migration, before _handles/legacy-org.json update
    const origWrite = storage.write.bind(storage);
    let failHandleWrite = true;
    storage.write = async (path, data) => {
      if (failHandleWrite && path === 'marketplace-registry/_handles/legacy-org.json') {
        failHandleWrite = false;
        throw new Error('simulated handle-index write failure');
      }
      return origWrite(path, data);
    };

    await expect(
      svc.migratePublisherOwnership({ 'tenant-legacy': 'user:tenant-legacy:usr_owner' }),
    ).rejects.toThrow('simulated handle-index write failure');

    // Re-running migration repairs the missing handle index without re-migrating meta.json
    const recovered = await svc.migratePublisherOwnership({ 'tenant-legacy': 'user:tenant-legacy:usr_owner' });
    expect(recovered).toEqual({
      migratedPackages: 0,
      skippedPackages: 1,
      migratedHandles: 1,
    });

    // Third run is strictly a no-op
    const third = await svc.migratePublisherOwnership({ 'tenant-legacy': 'user:tenant-legacy:usr_owner' });
    expect(third).toEqual({
      migratedPackages: 0,
      skippedPackages: 1,
      migratedHandles: 0,
    });

    // Restarted service with cold cache honors migrated ownership
    const restarted = makeService(storage, new InMemoryCache());
    const entry = await restarted.getEntry('legacy-org', 'old-plugin');
    expect(entry?.authorNamespaceId).toBe('user:tenant-legacy:usr_owner');
    expect((entry as { legacyAuthorNamespaceId?: string } | null)?.legacyAuthorNamespaceId).toBe('tenant-legacy');

    // Old tenantId can no longer mutate; migrated principal can
    const reqOld11 = makePublishReq('legacy-org', 'old-plugin', '1.1.0', 'private');
    await expect(
      restarted.publish(tarballFor(reqOld11, 'v2'), reqOld11, 'legacy-org', 'tenant-legacy'),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      restarted.publish(tarballFor(reqOld11, 'v2'), reqOld11, 'legacy-org', 'user:tenant-legacy:usr_owner'),
    ).resolves.toMatchObject({ handle: 'legacy-org', name: 'old-plugin', version: '1.1.0' });

    const ownerRecord = await storage.read('marketplace-registry/_handles/legacy-org.json');
    expect(ownerRecord).not.toBeNull();
    expect(JSON.parse(ownerRecord!.toString('utf8'))).toMatchObject({
      handle: 'legacy-org',
      publisherId: 'user:tenant-legacy:usr_owner',
      migratedFromNamespaceId: 'tenant-legacy',
    });
  });
});
