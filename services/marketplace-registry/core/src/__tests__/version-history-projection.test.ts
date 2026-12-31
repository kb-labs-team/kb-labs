import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { IStorage } from '@kb-labs/core-platform';
import { InMemoryCache } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import type { RegistryEntry } from '@kb-labs/marketplace-registry-contracts';
import { RegistryService } from '../registry-service.js';

function createMemoryStorage(): IStorage {
  const files = new Map<string, Buffer>();
  return {
    async read(p: string) { return files.get(p) ?? null; },
    async write(p: string, data: Buffer) { files.set(p, Buffer.from(data)); },
    async writeIfNotExists(p: string, data: Buffer) {
      if (files.has(p)) { return false; }
      files.set(p, Buffer.from(data));
      return true;
    },
    async delete(p: string) { files.delete(p); },
    async exists(p: string) { return files.has(p); },
    async list(prefix: string) { return [...files.keys()].filter(k => k.startsWith(prefix)); },
  };
}

describe('RegistryService version history projections', () => {
  // case: S-478.2, S-478.3
  it('filters visibility before returning metadata, keeps stableVersion distinct from max SemVer, and sorts a copy', () => {
    const svc = new RegistryService({
      storage: createMemoryStorage(),
      cache: new InMemoryCache(),
      logger: new NoOpLogger(),
      baseUrl: 'http://127.0.0.1:4000',
    });

    const entry: RegistryEntry = {
      name: 'demo',
      authorHandle: 'alice',
      authorNamespaceId: 'pub-alice',
      primaryKind: 'plugin',
      visibility: 'public',
      trust: 'untrusted',
      allowlist: [],
      deprecated: false,
      featured: false,
      badges: [],
      tags: ['demo'],
      meta: { name: 'Demo', identity: '@alice/demo', version: '1.0.0' },
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-03-01T00:00:00Z',
      channels: {
        stable: { channel: 'stable', version: '1.0.0', updatedAt: '2026-01-01T00:00:00Z', updatedBy: 'pub-alice', revision: 1 },
        canary: { channel: 'canary', version: '2.0.0-canary.1', updatedAt: '2026-03-01T00:00:00Z', updatedBy: 'pub-alice', revision: 2 },
      },
      versions: [
        {
          version: '1.0.0',
          publishedAt: '2026-01-01T00:00:00Z',
          integrity: 'sha256-v1',
          channel: 'stable',
          visibility: 'public',
          sizeBytes: 1000,
          releaseNotes: 'First stable',
        },
        {
          version: '1.5.0',
          publishedAt: '2026-02-01T00:00:00Z',
          integrity: 'sha256-v15',
          channel: 'candidate',
          visibility: 'private',
          sizeBytes: 1500,
          releaseNotes: 'Secret candidate',
        },
        {
          version: '2.0.0-canary.1',
          publishedAt: '2026-03-01T00:00:00Z',
          integrity: 'sha256-v2c',
          channel: 'canary',
          visibility: 'public',
          sizeBytes: 2000,
          releaseNotes: 'Public canary',
        },
      ],
    };

    const publicView = svc.getVersionHistoryView(entry, null, null, '1.0.0');
    expect(publicView).not.toBeNull();
    expect(publicView?.installedVersion).toBe('1.0.0');
    expect(publicView?.stableVersion).toBe('1.0.0');
    expect(publicView?.versions.map(v => v.version)).toEqual(['2.0.0-canary.1', '1.0.0']);
    expect(publicView?.versions.every(v => v.signatureStatus === 'unsigned')).toBe(true);
    expect(entry.versions.map(v => v.version)).toEqual(['1.0.0', '1.5.0', '2.0.0-canary.1']);

    const ownerView = svc.getVersionHistoryView(entry, 'pub-alice', null);
    expect(ownerView?.versions.map(v => v.version)).toEqual(['2.0.0-canary.1', '1.5.0', '1.0.0']);
  });

  // case: S-478.2, S-478.3
  it('returns undefined stableVersion when the explicit stable channel pointer is yanked', () => {
    const svc = new RegistryService({
      storage: createMemoryStorage(),
      cache: new InMemoryCache(),
      logger: new NoOpLogger(),
      baseUrl: 'http://127.0.0.1:4000',
    });

    const entry: RegistryEntry = {
      name: 'yanked-stable',
      authorHandle: 'alice',
      authorNamespaceId: 'pub-alice',
      primaryKind: 'plugin',
      visibility: 'public',
      trust: 'untrusted',
      allowlist: [],
      deprecated: false,
      featured: false,
      badges: [],
      tags: [],
      meta: { name: 'Yanked Stable', identity: '@alice/yanked-stable', version: '1.1.0' },
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-02-01T00:00:00Z',
      channels: {
        stable: { channel: 'stable', version: '1.1.0', updatedAt: '2026-02-01T00:00:00Z', updatedBy: 'pub-alice', revision: 2 },
      },
      versions: [
        { version: '1.0.0', publishedAt: '2026-01-01T00:00:00Z', integrity: 'sha256-v1', channel: 'stable', visibility: 'public' },
        { version: '1.1.0', publishedAt: '2026-02-01T00:00:00Z', integrity: 'sha256-v11', channel: 'stable', visibility: 'public', yanked: true, yankReason: 'Security issue' },
      ],
    };

    const view = svc.getVersionHistoryView(entry, null, null);
    expect(view?.stableVersion).toBeUndefined();
    expect(view?.versions.find(v => v.version === '1.1.0')?.yankReason).toBe('Security issue');

    const visible = svc.getVisibleEntry(entry, null, null);
    expect(visible?.stableVersion).toBeUndefined();
  });

  // case: S-478.5
  it('cryptographically verifies Ed25519 signatures instead of trusting signature presence', () => {
    const { privateKey } = generateKeyPairSync('ed25519', {
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    const svc = new RegistryService({
      storage: createMemoryStorage(),
      cache: new InMemoryCache(),
      logger: new NoOpLogger(),
      baseUrl: 'http://127.0.0.1:4000',
      signingPrivateKey: privateKey,
    });

    const validPayload = Buffer.from(JSON.stringify({ integrity: 'sha256-good', pkg: 'kb-labs/official@1.0.0' }));
    const validSig = cryptoSign(null, validPayload, { key: privateKey, format: 'pem' }).toString('base64');

    const entry: RegistryEntry = {
      name: 'official',
      authorHandle: 'kb-labs',
      authorNamespaceId: 'pub-kb-labs',
      primaryKind: 'plugin',
      visibility: 'public',
      trust: 'trusted',
      allowlist: [],
      deprecated: false,
      featured: false,
      badges: [],
      tags: [],
      meta: { name: 'Official', identity: '@kb-labs/official', version: '1.0.0' },
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-03-01T00:00:00Z',
      versions: [
        {
          version: '1.0.0',
          publishedAt: '2026-01-01T00:00:00Z',
          integrity: 'sha256-good',
          channel: 'stable',
          visibility: 'public',
          signature: { algorithm: 'ed25519', value: validSig, signer: 'kb-labs-platform', signedAt: '2026-01-01T00:00:00Z', verifiedChecks: ['integrity'] },
        },
        {
          version: '1.1.0',
          publishedAt: '2026-02-01T00:00:00Z',
          integrity: 'sha256-tampered',
          channel: 'stable',
          visibility: 'public',
          signature: { algorithm: 'ed25519', value: validSig, signer: 'kb-labs-platform', signedAt: '2026-02-01T00:00:00Z', verifiedChecks: ['integrity'] },
        },
        {
          version: '1.2.0',
          publishedAt: '2026-03-01T00:00:00Z',
          integrity: 'sha256-unsigned',
          channel: 'stable',
          visibility: 'public',
        },
      ],
    };

    const view = svc.getVersionHistoryView(entry, null, null);
    expect(view?.versions.find(v => v.version === '1.0.0')?.signatureStatus).toBe('verified');
    expect(view?.versions.find(v => v.version === '1.1.0')?.signatureStatus).toBe('invalid');
    expect(view?.versions.find(v => v.version === '1.2.0')?.signatureStatus).toBe('unsigned');
  });
});
