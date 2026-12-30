import { describe, expect, it } from 'vitest';
import {
  computePermissionsFingerprintHex,
  evaluatePackageTrustState,
  type TrustCapableEntry,
  type TrustStoreData,
} from './marketplace-trust';

const EMPTY_PERMS_FP = '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const SAMPLE_SHA256 = 'a'.repeat(64);
const OTHER_SHA256 = 'b'.repeat(64);

function makeEntry(overrides: Partial<TrustCapableEntry> = {}): TrustCapableEntry {
  return {
    id: '@kb-labs/sample',
    version: '1.0.0',
    source: 'local',
    primaryKind: 'plugin',
    enabled: true,
    scope: 'platform',
    artifactSha256: SAMPLE_SHA256,
    marketplaceSourceKeyFingerprint: 'key-fp-1',
    ...overrides,
  };
}

function makePinnedStore(overrides: Partial<TrustStoreData['grants'][number]> = {}): TrustStoreData {
  return {
    schema: 'kb.marketplace-trust/1',
    topology: 'local',
    grants: [
      {
        id: '@kb-labs/sample',
        kind: 'plugin',
        scope: 'platform',
        mode: 'pinned',
        version: '1.0.0',
        artifactSha256: SAMPLE_SHA256,
        keyId: 'key-fp-1',
        source: 'local',
        permissionsFingerprint: EMPTY_PERMS_FP,
        grantedAt: '2026-12-30T20:00:00.000Z',
        grantedBy: 'local-admin',
        ...overrides,
      },
    ],
  };
}

describe('computePermissionsFingerprintHex', () => {
  it('returns the canonical SHA-256 hex digest for empty and undefined permissions', async () => {
    expect(await computePermissionsFingerprintHex(undefined)).toBe(EMPTY_PERMS_FP);
    expect(await computePermissionsFingerprintHex({})).toBe(EMPTY_PERMS_FP);
  });

  // case: S-433.5
  it('normalizes key order and duplicate entries while distinguishing expanded permissions', async () => {
    const a = await computePermissionsFingerprintHex({ fs: { read: ['a', 'b'] }, env: ['X'] });
    const b = await computePermissionsFingerprintHex({ env: ['X', 'X'], fs: { read: ['b', 'a'] } });
    const expanded = await computePermissionsFingerprintHex({ fs: { read: ['a', 'b', 'c'] }, env: ['X'] });

    expect(a).toMatch(/^[a-f0-9]{64}$/);
    expect(a).toBe(b);
    expect(expanded).not.toBe(a);
  });
});

describe('evaluatePackageTrustState', () => {
  it('trusts a pinned package when version, digest, key, and permissions match', () => {
    const state = evaluatePackageTrustState({
      entry: makeEntry(),
      kind: 'plugin',
      scope: 'platform',
      version: '1.0.0',
      trustStore: makePinnedStore(),
      computedPermFp: EMPTY_PERMS_FP,
      hasManifest: true,
    });

    expect(state).toEqual({
      requiresGate: true,
      tier: 'trusted-local',
      needsTrust: false,
      isLinked: false,
      sha256: SAMPLE_SHA256,
    });
  });

  // case: S-433.3, S-433.5
  it('detects version, digest, key, permissions, and live-dev-path source drift', () => {
    const base = {
      kind: 'plugin' as const,
      scope: 'platform' as const,
      hasManifest: true,
    };

    expect(evaluatePackageTrustState({
      ...base,
      entry: makeEntry({ version: '1.0.1' }),
      version: '1.0.1',
      trustStore: makePinnedStore(),
      computedPermFp: EMPTY_PERMS_FP,
    }).driftReason).toBe('version');

    expect(evaluatePackageTrustState({
      ...base,
      entry: makeEntry({ artifactSha256: OTHER_SHA256 }),
      version: '1.0.0',
      trustStore: makePinnedStore(),
      computedPermFp: EMPTY_PERMS_FP,
    }).driftReason).toBe('digest');

    expect(evaluatePackageTrustState({
      ...base,
      entry: makeEntry({ marketplaceSourceKeyFingerprint: 'key-fp-2' }),
      version: '1.0.0',
      trustStore: makePinnedStore(),
      computedPermFp: EMPTY_PERMS_FP,
    }).driftReason).toBe('key');

    expect(evaluatePackageTrustState({
      ...base,
      entry: makeEntry(),
      version: '1.0.0',
      trustStore: makePinnedStore(),
      computedPermFp: 'c'.repeat(64),
    }).driftReason).toBe('permissions');

    expect(evaluatePackageTrustState({
      ...base,
      entry: makeEntry({ link: './other/sample' }),
      version: '1.0.0',
      trustStore: makePinnedStore({
        mode: 'live-dev-path',
        resolvedPath: '/repo/plugins/sample',
      }),
      computedPermFp: EMPTY_PERMS_FP,
    }).driftReason).toBe('source');
  });

  it('skips the trust gate for non-local packages without untrusted markers', () => {
    expect(evaluatePackageTrustState({
      entry: makeEntry({ source: 'registry', trust: undefined, trustApprovalRequired: false }),
      kind: 'plugin',
      scope: 'platform',
      trustStore: makePinnedStore(),
    })).toEqual({
      requiresGate: false,
      tier: 'trusted-local',
      needsTrust: false,
      isLinked: false,
    });
  });
});
