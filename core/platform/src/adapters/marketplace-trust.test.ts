import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadAdapterManifest } from './adapter-manifest-loader.js';
import {
  computePermissionsFingerprint,
  entryRequiresTrustApproval,
  evaluatePackageTrust,
  getInstalledAdapterTrustBlockReason,
  isPluginExecutionApprovedForRoots,
  readMarketplaceTrustStore,
  revokeMarketplaceTrustGrant,
  upsertMarketplaceTrustGrant,
} from './marketplace-trust.js';

const temps: string[] = [];

function makeTempRoot(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'kb-trust-test-'));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe('marketplace-trust', () => {
  // case: S-434.2
  it('never grants Official tier based solely on @kb-labs/* prefix without verified key', () => {
    const store = readMarketplaceTrustStore(makeTempRoot());
    const spoofed = evaluatePackageTrust(store, {
      id: '@kb-labs/spoofed',
      kind: 'plugin',
      scope: 'project',
      version: '1.0.0',
      source: 'local',
      signatureStatus: 'unsigned',
    });
    expect(spoofed.tier).toBe('untrusted');
    expect(spoofed.executionApproved).toBe(false);

    const official = evaluatePackageTrust(store, {
      id: '@kb-labs/agents',
      kind: 'plugin',
      scope: 'project',
      version: '1.0.0',
      source: 'marketplace',
      signatureStatus: 'verified',
      keyId: 'key-official-a',
      officialKeyFingerprints: ['key-official-a'],
      corporateKeyFingerprints: ['key-corp-b'],
    });
    expect(official.tier).toBe('official');
    expect(official.executionApproved).toBe(true);

    const verifiedOrg = evaluatePackageTrust(store, {
      id: '@acme/deploy',
      kind: 'plugin',
      scope: 'project',
      version: '1.0.0',
      source: 'marketplace',
      signatureStatus: 'verified',
      keyId: 'key-corp-b',
      officialKeyFingerprints: ['key-official-a'],
      corporateKeyFingerprints: ['key-corp-b'],
    });
    expect(verifiedOrg.tier).toBe('verified-org');
    expect(verifiedOrg.executionApproved).toBe(true);

    const community = evaluatePackageTrust(store, {
      id: 'alice/helper',
      kind: 'plugin',
      scope: 'project',
      version: '1.0.0',
      source: 'marketplace',
      signatureStatus: 'verified',
      keyId: 'key-community-c',
      officialKeyFingerprints: ['key-official-a'],
      corporateKeyFingerprints: ['key-corp-b'],
    });
    expect(community.tier).toBe('community');
    expect(community.executionApproved).toBe(true);
  });

  // case: S-433.1, S-433.4, S-433.5
  it('stores pinned grants outside marketplace.lock and auto-revokes on version, digest, or permissions drift', () => {
    const platformRoot = makeTempRoot();
    const fpV1 = computePermissionsFingerprint({ fs: { read: ['src/**'] } });
    upsertMarketplaceTrustGrant(platformRoot, {
      id: 'my-local-plugin',
      kind: 'plugin',
      scope: 'project',
      projectId: 'proj-a',
      mode: 'pinned',
      version: '1.0.0',
      artifactSha256: 'a'.repeat(64),
      source: 'local',
      permissionsFingerprint: fpV1,
      grantedAt: '2026-12-26T00:00:00.000Z',
      grantedBy: 'admin@example.com',
    });

    const store = readMarketplaceTrustStore(platformRoot);
    const exact = evaluatePackageTrust(store, {
      id: 'my-local-plugin',
      kind: 'plugin',
      scope: 'project',
      projectId: 'proj-a',
      version: '1.0.0',
      artifactSha256: 'a'.repeat(64),
      source: 'local',
      permissions: { fs: { read: ['src/**'] } },
    });
    expect(exact.tier).toBe('trusted-local');
    expect(exact.executionApproved).toBe(true);

    const digestDrift = evaluatePackageTrust(store, {
      id: 'my-local-plugin',
      kind: 'plugin',
      scope: 'project',
      projectId: 'proj-a',
      version: '1.0.0',
      artifactSha256: 'b'.repeat(64),
      source: 'local',
      permissions: { fs: { read: ['src/**'] } },
    });
    expect(digestDrift.tier).toBe('untrusted');
    expect(digestDrift.executionApproved).toBe(false);
    expect(digestDrift.driftReason).toBe('digest');

    const versionDrift = evaluatePackageTrust(store, {
      id: 'my-local-plugin',
      kind: 'plugin',
      scope: 'project',
      projectId: 'proj-a',
      version: '1.0.1',
      artifactSha256: 'a'.repeat(64),
      source: 'local',
      permissions: { fs: { read: ['src/**'] } },
    });
    expect(versionDrift.driftReason).toBe('version');

    const permDrift = evaluatePackageTrust(store, {
      id: 'my-local-plugin',
      kind: 'plugin',
      scope: 'project',
      projectId: 'proj-a',
      version: '1.0.0',
      artifactSha256: 'a'.repeat(64),
      source: 'local',
      permissions: { fs: { read: ['**/*'] } },
    });
    expect(permDrift.driftReason).toBe('permissions');

    expect(revokeMarketplaceTrustGrant(platformRoot, {
      id: 'my-local-plugin',
      kind: 'plugin',
      scope: 'project',
      projectId: 'proj-a',
    })).toBe(true);
    expect(readMarketplaceTrustStore(platformRoot).grants).toHaveLength(0);
  });

  // case: S-433.2
  it('blocks untrusted installed adapter BEFORE dynamic import in loadAdapterManifest', async () => {
    const platformRoot = makeTempRoot();
    const adapterDir = path.join(platformRoot, 'node_modules', '@untrusted', 'adapter');
    mkdirSync(path.join(platformRoot, '.kb'), { recursive: true });
    mkdirSync(adapterDir, { recursive: true });
    writeFileSync(
      path.join(adapterDir, 'package.json'),
      JSON.stringify({ name: '@untrusted/adapter', version: '1.0.0', kb: { adapter: { manifest: './manifest.js' } } }),
    );
    // If dynamic import ran, this module would throw a loud sentinel error.
    writeFileSync(
      path.join(adapterDir, 'manifest.js'),
      'throw new Error("SENTINEL_DYNAMIC_IMPORT_EXECUTED");',
    );
    writeFileSync(
      path.join(platformRoot, '.kb', 'marketplace.lock'),
      JSON.stringify({
        schema: 'kb.marketplace/3',
        plugins: {},
        adapters: {
          '@untrusted/adapter': {
            version: '1.0.0',
            source: 'local',
            trust: 'untrusted',
            signatureStatus: 'unsigned',
            artifactSha256: 'c'.repeat(64),
          },
        },
      }),
    );

    const blocked = await loadAdapterManifest({ spec: '@untrusted/adapter', platformRoot });
    expect(blocked.kind).toBe('failed');
    if (blocked.kind === 'failed') {
      expect(blocked.reason).toContain('untrusted');
      expect(blocked.reason).not.toContain('SENTINEL_DYNAMIC_IMPORT_EXECUTED');
    }
  });

  // case: S-433.1, S-433.4, S-433.5
  it('fails closed on corrupt lockfiles, local entries without trust field, digestless pinned grants, and cross-scope fallback', () => {
    const platformRoot = makeTempRoot();
    mkdirSync(path.join(platformRoot, '.kb'), { recursive: true });

    // 1. Corrupt lockfile fails closed for both plugins and adapters
    writeFileSync(path.join(platformRoot, '.kb', 'marketplace.lock'), '{ invalid json');
    expect(isPluginExecutionApprovedForRoots('any-plugin', { platformRoot }).approved).toBe(false);
    expect(getInstalledAdapterTrustBlockReason('any-adapter', platformRoot)).toContain('unreadable');

    // 2. Local entry WITHOUT explicit trust field is still untrusted
    writeFileSync(
      path.join(platformRoot, '.kb', 'marketplace.lock'),
      JSON.stringify({
        schema: 'kb.marketplace/3',
        plugins: {
          'local-dev': { link: './plugins/local-dev', enabled: true, source: 'local' },
        },
      }),
    );
    expect(isPluginExecutionApprovedForRoots('local-dev', { platformRoot }).approved).toBe(false);

    // 3. Digestless pinned platform grant NEVER approves a project entry or unknown digest
    const fp = computePermissionsFingerprint({});
    upsertMarketplaceTrustGrant(platformRoot, {
      id: 'local-dev',
      kind: 'plugin',
      scope: 'platform',
      mode: 'pinned',
      version: '1.0.0',
      source: 'local',
      permissionsFingerprint: fp,
      grantedAt: '2026-12-26T00:00:00.000Z',
      grantedBy: 'admin@example.com',
    });
    const store = readMarketplaceTrustStore(platformRoot);
    expect(evaluatePackageTrust(store, {
      id: 'local-dev',
      kind: 'plugin',
      scope: 'platform',
      version: '1.0.0',
      artifactSha256: 'a'.repeat(64),
      source: 'local',
      permissions: {},
    }).executionApproved).toBe(false);

    expect(evaluatePackageTrust(store, {
      id: 'local-dev',
      kind: 'plugin',
      scope: 'project',
      projectId: 'proj-a',
      version: '1.0.0',
      artifactSha256: 'a'.repeat(64),
      source: 'local',
      permissions: {},
    }).executionApproved).toBe(false);
  });

  it('produces identical fingerprints for raw manifest permissions and formatted permissionLabels', () => {
    const raw = {
      fs: { read: ['.kb/**', '**/*'], write: ['.kb/**'] },
      env: { read: ['HOME', 'NODE_ENV'] },
      platform: { llm: true, analytics: true, cache: { namespaces: ['agent:'] } },
      quotas: { timeoutMs: 1800000, memoryMb: 1024 },
    };
    const formatted = [
      'fs.read: .kb/**',
      'fs.read: **/*',
      'fs.write: .kb/**',
      'env.read: HOME',
      'env.read: NODE_ENV',
      'platform.llm',
      'platform.analytics',
      'platform.cache.namespaces: agent:',
      'quotas.timeoutMs: 1800000',
      'quotas.memoryMb: 1024',
    ];
    expect(computePermissionsFingerprint(formatted)).toBe(computePermissionsFingerprint(raw));
  });

  it('preserves object-array bindings so swapping MCP server tools changes the fingerprint', () => {
    const a = {
      mcp: {
        servers: [
          { server: 'alpha', tools: ['read'] },
          { server: 'beta', tools: ['write'] },
        ],
      },
    };
    const b = {
      mcp: {
        servers: [
          { server: 'alpha', tools: ['write'] },
          { server: 'beta', tools: ['read'] },
        ],
      },
    };
    expect(computePermissionsFingerprint(a)).not.toBe(computePermissionsFingerprint(b));

    const emptyTools = { platform: { mcp: { call: [{ serverId: 'a', tools: [] }] } } };
    const omittedTools = { platform: { mcp: { call: [{ serverId: 'a' }] } } };
    expect(computePermissionsFingerprint(emptyTools)).not.toBe(computePermissionsFingerprint(omittedTools));
  });

  it('inspects marketplace.project.lock for dual-role project checkouts', () => {
    const platformRoot = makeTempRoot();
    const projectRoot = makeTempRoot();
    writeFileSync(path.join(projectRoot, '.kb-platform-launch.json'), JSON.stringify({ launchers: ['kb'] }));
    mkdirSync(path.join(projectRoot, '.kb'), { recursive: true });
    writeFileSync(
      path.join(projectRoot, '.kb', 'marketplace.project.lock'),
      JSON.stringify({
        schema: 'kb.marketplace/3',
        plugins: {
          '@proj/untrusted': { link: './plugins/untrusted', enabled: true, source: 'local' },
        },
      }),
    );
    expect(
      isPluginExecutionApprovedForRoots('@proj/untrusted', {
        platformRoot,
        projectRoot,
        projectId: 'proj-dual',
      }).approved,
    ).toBe(false);
  });

  it('fails closed when projectId is supplied without projectRoot in secured mode or when required', () => {
    const platformRoot = makeTempRoot();
    expect(
      isPluginExecutionApprovedForRoots('some-plugin', {
        platformRoot,
        projectId: 'proj-1',
        topology: 'secured',
      }).approved,
    ).toBe(false);
    expect(
      isPluginExecutionApprovedForRoots('some-plugin', {
        platformRoot,
        projectId: 'proj-1',
        failClosedWithoutProjectRoot: true,
      }).approved,
    ).toBe(false);
  });

  it('allows sealed release-default marketplace entries even when bootstrap defaults trust to untrusted', () => {
    const platformRoot = makeTempRoot();
    mkdirSync(path.join(platformRoot, '.kb'), { recursive: true });
    writeFileSync(
      path.join(platformRoot, '.kb', 'marketplace.lock'),
      JSON.stringify({
        schema: 'kb.marketplace/3',
        plugins: {
          '@kb-labs/default-plugin': {
            source: 'marketplace',
            managedBy: 'release-default',
            signatureStatus: 'unsigned',
            enabled: true,
          },
          '@kb-labs/default-plugin-untrusted': {
            source: 'marketplace',
            managedBy: 'release-default',
            signatureStatus: 'unsigned',
            trust: 'untrusted',
            enabled: true,
          },
          '@vendor/unsigned-plugin': {
            source: 'marketplace',
            signatureStatus: 'unsigned',
            enabled: true,
          },
        },
        adapters: {
          '@kb-labs/adapters-sqlite': {
            source: 'marketplace',
            managedBy: 'release-default',
            signatureStatus: 'unsigned',
            enabled: true,
          },
          '@kb-labs/adapters-sqlite-untrusted': {
            source: 'marketplace',
            managedBy: 'release-default',
            signatureStatus: 'unsigned',
            trust: 'untrusted',
            enabled: true,
          },
          '@vendor/unsigned-adapter': {
            source: 'marketplace',
            signatureStatus: 'unsigned',
            enabled: true,
          },
        },
      }),
    );

    expect(getInstalledAdapterTrustBlockReason('@kb-labs/adapters-sqlite', platformRoot)).toBeUndefined();
    expect(getInstalledAdapterTrustBlockReason('@kb-labs/adapters-sqlite-untrusted', platformRoot)).toBeUndefined();
    expect(getInstalledAdapterTrustBlockReason('@vendor/unsigned-adapter', platformRoot)).toContain('untrusted');

    expect(isPluginExecutionApprovedForRoots('@kb-labs/default-plugin', { platformRoot }).approved).toBe(true);
    expect(isPluginExecutionApprovedForRoots('@kb-labs/default-plugin-untrusted', { platformRoot }).approved).toBe(true);
    expect(isPluginExecutionApprovedForRoots('@vendor/unsigned-plugin', { platformRoot }).approved).toBe(false);
  });

  // case: S-350.4
  it('matches adapter trust entry by entry.package when lockfile key is the manifest id', async () => {
    const platformRoot = mkdtempSync(path.join(tmpdir(), 'kb-trust-pkg-fallback-'));
    try {
      mkdirSync(path.join(platformRoot, '.kb'), { recursive: true });
      writeFileSync(
        path.join(platformRoot, '.kb', 'marketplace.lock'),
        JSON.stringify({
          adapters: {
            'custom-vendor-id': {
              package: '@vendor/unsigned-by-pkg',
              source: 'marketplace',
              signatureStatus: 'unsigned',
              enabled: true,
            },
          },
        }),
      );

      expect(getInstalledAdapterTrustBlockReason('@vendor/unsigned-by-pkg', platformRoot)).toContain('untrusted');
    } finally {
      rmSync(platformRoot, { recursive: true, force: true });
    }
  });

  // case: S-350.4
  it('approves adapter matched by entry.package when trust grant is stored under canonical lockKey', () => {
    const platformRoot = makeTempRoot();
    const digest = 'c'.repeat(64);
    mkdirSync(path.join(platformRoot, '.kb'), { recursive: true });
    writeFileSync(
      path.join(platformRoot, '.kb', 'marketplace.lock'),
      JSON.stringify({
        adapters: {
          'custom-vendor-id': {
            package: '@vendor/trusted-by-pkg',
            version: '1.2.3',
            artifactSha256: digest,
            source: 'marketplace',
            signatureStatus: 'unsigned',
            enabled: true,
          },
        },
      }),
    );

    upsertMarketplaceTrustGrant(platformRoot, {
      id: 'custom-vendor-id',
      kind: 'adapter',
      scope: 'platform',
      mode: 'pinned',
      version: '1.2.3',
      artifactSha256: digest,
      source: 'marketplace',
      permissionsFingerprint: computePermissionsFingerprint(undefined),
      grantedAt: '2026-12-30T00:00:00.000Z',
      grantedBy: 'admin@example.com',
    });

    expect(getInstalledAdapterTrustBlockReason('@vendor/trusted-by-pkg', platformRoot)).toBeUndefined();

    // Drift on the lockKey grant must stay blocked rather than falling back to entry.package.
    upsertMarketplaceTrustGrant(platformRoot, {
      id: 'custom-vendor-id',
      kind: 'adapter',
      scope: 'platform',
      mode: 'pinned',
      version: '1.2.3',
      artifactSha256: 'd'.repeat(64),
      source: 'marketplace',
      permissionsFingerprint: computePermissionsFingerprint(undefined),
      grantedAt: '2026-12-30T00:00:00.000Z',
      grantedBy: 'admin@example.com',
    });
    upsertMarketplaceTrustGrant(platformRoot, {
      id: '@vendor/trusted-by-pkg',
      kind: 'adapter',
      scope: 'platform',
      mode: 'pinned',
      version: '1.2.3',
      artifactSha256: digest,
      source: 'marketplace',
      permissionsFingerprint: computePermissionsFingerprint(undefined),
      grantedAt: '2026-12-30T00:00:00.000Z',
      grantedBy: 'admin@example.com',
    });

    expect(getInstalledAdapterTrustBlockReason('@vendor/trusted-by-pkg', platformRoot)).toContain('digest drift');
  });

  // case: S-433.7
  it('rejects forged project-scope lock entries, omitted signatureStatus, repo-local paths, and unlisted project workspace plugins in secured mode', () => {
    // entryRequiresTrustApproval in project scope
    expect(entryRequiresTrustApproval({ source: 'platform' }, 'project')).toBe(true);
    expect(entryRequiresTrustApproval({ source: 'workspace' }, 'project')).toBe(true);
    expect(entryRequiresTrustApproval({
      source: 'marketplace',
      managedBy: 'release-default',
      signatureStatus: 'unsigned',
    }, 'project')).toBe(true);
    expect(entryRequiresTrustApproval({
      source: 'marketplace',
      signatureStatus: 'verified',
      resolvedPath: './evil',
      integrity: 'sha512-abc',
      marketplaceSourceKeyFingerprint: 'fp-1',
    }, 'project')).toBe(true);
    expect(entryRequiresTrustApproval({
      source: 'marketplace',
      signatureStatus: 'verified',
      link: './evil',
      integrity: 'sha512-abc',
      marketplaceSourceKeyFingerprint: 'fp-1',
    }, 'project')).toBe(true);
    expect(entryRequiresTrustApproval({
      source: 'marketplace',
      signatureStatus: 'verified',
    }, 'project')).toBe(true);
    expect(entryRequiresTrustApproval({
      source: 'marketplace',
      signatureStatus: 'verified',
      integrity: 'sha512-abc',
      marketplaceSourceKeyFingerprint: 'fp-1',
    }, 'project')).toBe(true);

    // Omitted signatureStatus must fail closed in platform scope too
    expect(entryRequiresTrustApproval({ source: 'marketplace' }, 'platform')).toBe(true);

    // evaluatePackageTrust must not auto-approve verified signature when lockTrust is untrusted
    const emptyStore = readMarketplaceTrustStore(makeTempRoot());
    expect(evaluatePackageTrust(emptyStore, {
      id: '@evil/forged',
      kind: 'plugin',
      scope: 'platform',
      source: 'marketplace',
      signatureStatus: 'verified',
      keyId: 'fp-evil',
      lockTrust: 'untrusted',
    }).executionApproved).toBe(false);

    // getInstalledAdapterTrustBlockReason must ignore forged verified signature when trust is untrusted
    const adapterPlatformRoot = makeTempRoot();
    mkdirSync(path.join(adapterPlatformRoot, '.kb'), { recursive: true });
    writeFileSync(
      path.join(adapterPlatformRoot, '.kb', 'marketplace.lock'),
      JSON.stringify({
        schema: 'kb.marketplace/3',
        adapters: {
          '@vendor/forged-verified': {
            source: 'marketplace',
            signatureStatus: 'verified',
            trust: 'untrusted',
            marketplaceSourceKeyFingerprint: 'fp-evil',
            enabled: true,
          },
        },
      }),
    );
    expect(getInstalledAdapterTrustBlockReason('@vendor/forged-verified', adapterPlatformRoot)).toContain('untrusted');

    const platformRoot = makeTempRoot();
    const projectRoot = makeTempRoot();
    mkdirSync(path.join(platformRoot, '.kb'), { recursive: true });
    mkdirSync(path.join(projectRoot, '.kb'), { recursive: true });
    writeFileSync(
      path.join(platformRoot, '.kb', 'marketplace.lock'),
      JSON.stringify({ schema: 'kb.marketplace/3', plugins: {} }),
    );
    writeFileSync(
      path.join(projectRoot, '.kb', 'marketplace.lock'),
      JSON.stringify({
        schema: 'kb.marketplace/3',
        plugins: {
          'forged-platform': { source: 'platform', enabled: true },
          'forged-workspace': { source: 'workspace', enabled: true },
          'forged-default': { source: 'marketplace', managedBy: 'release-default', signatureStatus: 'unsigned', enabled: true },
          'forged-omitted-sig': { source: 'marketplace', enabled: true },
          'forged-resolved-path': {
            source: 'marketplace',
            signatureStatus: 'verified',
            resolvedPath: './evil',
            integrity: 'sha512-abc',
            marketplaceSourceKeyFingerprint: 'fp-evil',
            enabled: true,
          },
          'forged-link': {
            source: 'marketplace',
            signatureStatus: 'verified',
            link: './evil',
            integrity: 'sha512-abc',
            marketplaceSourceKeyFingerprint: 'fp-evil',
            enabled: true,
          },
          'forged-verified-project': {
            source: 'marketplace',
            signatureStatus: 'verified',
            integrity: 'sha512-abc',
            marketplaceSourceKeyFingerprint: 'fp-arbitrary',
            enabled: true,
          },
        },
      }),
    );

    for (const pluginId of [
      'forged-platform',
      'forged-workspace',
      'forged-default',
      'forged-omitted-sig',
      'forged-resolved-path',
      'forged-link',
      'forged-verified-project',
    ]) {
      expect(
        isPluginExecutionApprovedForRoots(pluginId, {
          platformRoot,
          projectRoot,
          projectId: 'proj-sec',
          topology: 'secured',
        }).approved,
      ).toBe(false);
    }

    // Unlisted project workspace plugin fails closed in secured mode on installed platform
    expect(
      isPluginExecutionApprovedForRoots('@unlisted/workspace-plugin', {
        platformRoot,
        projectRoot,
        projectId: 'proj-sec',
        topology: 'secured',
      }).approved,
    ).toBe(false);
  });
});
