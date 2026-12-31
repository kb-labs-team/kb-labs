import { afterEach, describe, expect, it, vi } from 'vitest';
import { RegistryCatalogClient } from '../registry-catalog-client.js';

describe('RegistryCatalogClient version history projections (U7)', () => {
  afterEach(() => vi.unstubAllGlobals());

  // case: S-478.2, S-478.3
  it('preserves stableVersion distinct from max SemVer, channels, deprecation, and per-version history fields without mutating input', async () => {
    const rawVersions = [
      {
        version: '1.0.0',
        publishedAt: '2026-01-01T00:00:00Z',
        integrity: 'sha256-v1',
        primaryKind: 'plugin',
        channel: 'stable',
        visibility: 'public',
        sizeBytes: 1024,
        releaseNotes: 'Initial stable release',
        signatureStatus: 'verified',
      },
      {
        version: '2.0.0-canary.1',
        publishedAt: '2026-03-01T00:00:00Z',
        integrity: 'sha256-v2c',
        primaryKind: 'plugin',
        channel: 'canary',
        visibility: 'public',
        sizeBytes: 2048,
        releaseNotes: 'Canary build',
        signatureStatus: 'unsigned',
      },
      {
        version: '1.1.0',
        publishedAt: '2026-02-01T00:00:00Z',
        integrity: 'sha256-v11',
        primaryKind: 'plugin',
        channel: 'stable',
        visibility: 'public',
        yanked: true,
        yankReason: 'Critical bug',
        deprecated: true,
        deprecateMessage: 'Upgrade to 1.2.0',
        sizeBytes: 1536,
        signatureStatus: 'unsigned',
      },
    ];
    const detail = {
      authorHandle: 'alice',
      name: 'demo',
      primaryKind: 'plugin',
      stableVersion: '1.0.0',
      channels: {
        stable: { version: '1.0.0', updatedAt: '2026-01-01T00:00:00Z', revision: 1 },
        canary: { version: '2.0.0-canary.1', updatedAt: '2026-03-01T00:00:00Z', revision: 2 },
      },
      deprecated: false,
      trust: 'untrusted',
      meta: { name: 'Demo', identity: '@alice/demo', version: '1.0.0' },
      versions: rawVersions,
    };

    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(detail), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const client = new RegistryCatalogClient('https://api.example.test/api/v1/registry');

    const pkg = await client.getPackage('alice', 'demo');
    expect(pkg).not.toBeNull();
    expect(pkg?.stableVersion).toBe('1.0.0');
    expect(pkg?.channels?.stable?.version).toBe('1.0.0');
    expect(pkg?.channels?.canary?.version).toBe('2.0.0-canary.1');
    expect(pkg?.deprecated).toBe(false);
    expect(pkg?.trust).toBe('untrusted');

    // Descending SemVer sort: 2.0.0-canary.1 > 1.1.0 > 1.0.0
    expect(pkg?.versions.map(v => v.version)).toEqual(['2.0.0-canary.1', '1.1.0', '1.0.0']);
    // Source order in payload fixture was not mutated
    expect(rawVersions.map(v => v.version)).toEqual(['1.0.0', '2.0.0-canary.1', '1.1.0']);

    const yanked = pkg?.versions.find(v => v.version === '1.1.0');
    expect(yanked).toMatchObject({
      channel: 'stable',
      yanked: true,
      yankReason: 'Critical bug',
      deprecated: true,
      deprecateMessage: 'Upgrade to 1.2.0',
      sizeBytes: 1536,
      signatureStatus: 'unsigned',
    });
    const stable = pkg?.versions.find(v => v.version === '1.0.0');
    expect(stable).toMatchObject({
      channel: 'stable',
      sizeBytes: 1024,
      releaseNotes: 'Initial stable release',
      signatureStatus: 'verified',
    });
  });

  // case: S-478.2
  it('preserves summary stableVersion, channels, deprecated, deprecateMessage, keywords, and publishedAt', async () => {
    const summary = {
      handle: 'alice',
      name: 'demo',
      fullName: 'alice/demo',
      identity: '@alice/demo',
      version: '1.0.0',
      stableVersion: '1.0.0',
      channels: {
        stable: { version: '1.0.0', updatedAt: '2026-01-01T00:00:00Z', revision: 1 },
      },
      deprecated: false,
      keywords: ['demo', 'plugin'],
      primaryKind: 'plugin',
      featured: false,
      badges: [],
      trust: 'untrusted',
      installs: 7,
      publishedAt: '2026-01-01T00:00:00Z',
    };

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => new Response(JSON.stringify([summary]), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })));
    const client = new RegistryCatalogClient('https://api.example.test/api/v1/registry');
    const [result] = await client.listPackages();
    expect(result).toEqual(summary);
  });

  // case: S-478.3
  it('orders pre-release identifiers correctly and preserves invalid signatureStatus', async () => {
    const detail = {
      authorHandle: 'kb-labs',
      name: 'core-plugin',
      primaryKind: 'plugin',
      meta: { name: 'Core Plugin', identity: '@kb-labs/core-plugin', version: '1.0.0' },
      versions: [
        { version: '1.0.0-alpha.10', publishedAt: '2026-01-02T00:00:00Z', integrity: 'sha256-a10', signatureStatus: 'invalid' },
        { version: '1.0.0-alpha.2', publishedAt: '2026-01-01T00:00:00Z', integrity: 'sha256-a2', signatureStatus: 'unsigned' },
        { version: '1.0.0', publishedAt: '2026-01-03T00:00:00Z', integrity: 'sha256-rel', signatureStatus: 'verified' },
        { version: '2.0.0-beta.1', publishedAt: '2026-01-04T00:00:00Z', integrity: 'sha256-b1', signatureStatus: 'unsigned' },
      ],
    };

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => new Response(JSON.stringify(detail), { status: 200 })));
    const client = new RegistryCatalogClient('https://api.example.test/api/v1/registry');
    const pkg = await client.getPackage('kb-labs', 'core-plugin');
    expect(pkg?.versions.map(v => v.version)).toEqual(['2.0.0-beta.1', '1.0.0', '1.0.0-alpha.10', '1.0.0-alpha.2']);
    expect(pkg?.versions.find(v => v.version === '1.0.0-alpha.10')?.signatureStatus).toBe('invalid');
    // stableVersion is not inferred from max SemVer when omitted
    expect(pkg?.stableVersion).toBeUndefined();
  });
});
