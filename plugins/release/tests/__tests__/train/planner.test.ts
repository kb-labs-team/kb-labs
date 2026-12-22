import { describe, it, expect } from 'vitest';
import {
  DEFAULT_GHCR_IMAGES,
  TRAIN_MANIFEST_SCHEMA,
  type MarketplaceCandidateInput,
} from '../../../src/contracts/schema/train.schema.js';
import {
  computePlanSha256,
  parseBreakingFlag,
  planReleaseTrain,
  sha256Hex,
  verifyPlanSha256,
} from '../../../src/core/train/index.js';

const COMMIT = 'a'.repeat(40);
const PREV_COMMIT = 'b'.repeat(40);
const SHA_A = sha256Hex('pkg-a');
const SHA_B = sha256Hex('pkg-b');
const SHA_B_PREV = sha256Hex('pkg-b-prev');

function makeMarketplaceCandidates(): MarketplaceCandidateInput[] {
  return [
    {
      package: '@kb-labs/mind',
      kind: 'plugin',
      baseVersion: '2.4.0',
      source: 'registry',
      sha256: SHA_A,
      integrity: 'sha256-unchanged==',
      fingerprint: 'fp-mind-same',
      previousFingerprint: 'fp-mind-same',
      previousVersion: '2.3.1',
      previousSha256: SHA_A,
      previousIntegrity: 'sha256-unchanged==',
      platformRange: '^1.8.0',
    },
    {
      package: '@kb-labs/adapters-fs',
      kind: 'adapter',
      baseVersion: '2.5.0',
      source: 'registry',
      sha256: SHA_B,
      integrity: 'sha256-changed==',
      fingerprint: 'fp-fs-new',
      previousFingerprint: 'fp-fs-old',
      previousVersion: '2.4.9',
      previousSha256: SHA_B_PREV,
      previousIntegrity: 'sha256-old==',
      platformRange: '^1.8.0',
    },
  ];
}

describe('release train planner — 4-track & channel invariants', () => {
  it('builds a sealed canary 4-track plan forbidding :latest and reusing unchanged Marketplace pins', () => {
    const plan = planReleaseTrain({
      channel: 'canary',
      version: '1.8.0-canary.42',
      sdkVersion: '1.8.0',
      commit: COMMIT,
      previousCommit: PREV_COMMIT,
      buildNumber: 42,
      marketplace: makeMarketplaceCandidates(),
      previousPointers: { 'platform.canary': '1.8.0-canary.41' },
      now: new Date('2026-12-22T12:00:00.000Z'),
    });

    expect(plan.schema).toBe(TRAIN_MANIFEST_SCHEMA);
    expect(plan.trainId).toBe('platform-1.8.0-canary.42-aaaaaaa');
    expect(plan.images.count).toBe(8);
    expect(plan.images.images).toEqual([...DEFAULT_GHCR_IMAGES]);
    expect(plan.images.includeLatest).toBe(false);
    expect(plan.images.tags).not.toContain('latest');
    expect(plan.images.tags).toEqual(['1.8.0-canary.42']);
    expect(plan.native.prerelease).toBe(true);
    expect(plan.platform.distTag).toBe('canary');

    // Changed-only Marketplace: @kb-labs/mind reused exact previous pin, @kb-labs/adapters-fs published prerelease
    expect(plan.marketplace.reused).toHaveLength(1);
    expect(plan.marketplace.reused[0]).toMatchObject({
      package: '@kb-labs/mind',
      version: '2.3.1',
      action: 'reuse',
      sha256: SHA_A,
      integrity: 'sha256-unchanged==',
    });
    expect(plan.marketplace.published).toHaveLength(1);
    expect(plan.marketplace.published[0]).toMatchObject({
      package: '@kb-labs/adapters-fs',
      version: '2.5.0-canary.42.gaaaaaaa',
      action: 'publish',
    });
    expect(plan.marketplace.defaultPins).toHaveLength(2);
    expect(verifyPlanSha256(plan)).toBe(true);
    expect(plan.compatibilityMatrix.upgradeClass).toBe('drop-in');
  });

  it('rejects non-prerelease canary version and prerelease stable version', () => {
    expect(() =>
      planReleaseTrain({
        channel: 'canary',
        version: '1.8.0',
        commit: COMMIT,
      }),
    ).toThrow(/prerelease/i);

    expect(() =>
      planReleaseTrain({
        channel: 'stable',
        version: '1.8.0-canary.1',
        commit: COMMIT,
      }),
    ).toThrow(/prerelease/i);
  });

  it('builds a stable plan allowing :latest tag and rejecting prerelease Marketplace packages', () => {
    const plan = planReleaseTrain({
      channel: 'stable',
      version: '1.8.0',
      commit: COMMIT,
      marketplace: makeMarketplaceCandidates(),
    });

    expect(plan.images.includeLatest).toBe(true);
    expect(plan.images.tags).toEqual(['1.8.0', 'latest']);
    expect(plan.native.prerelease).toBe(false);
    expect(plan.platform.distTag).toBe('latest');
    expect(plan.marketplace.published[0]?.version).toBe('2.5.0');

    expect(() =>
      planReleaseTrain({
        channel: 'stable',
        version: '1.8.0',
        commit: COMMIT,
        marketplace: [
          {
            package: '@kb-labs/adapters-fs',
            kind: 'adapter',
            baseVersion: '2.5.0',
            explicitVersion: '2.5.0-canary.9.gaaaaaaa',
            source: 'registry',
            sha256: SHA_B,
            integrity: 'sha256-x==',
            fingerprint: 'fp-1',
          },
        ],
      }),
    ).toThrow(/must never promote prerelease/i);
  });

  it('produces identical planSha256 regardless of input marketplace ordering and detects tampering', () => {
    const base = {
      channel: 'stable' as const,
      version: '1.8.0',
      commit: COMMIT,
      now: new Date('2026-12-22T12:00:00.000Z'),
    };
    const candidates = makeMarketplaceCandidates();
    const p1 = planReleaseTrain({ ...base, marketplace: candidates });
    const p2 = planReleaseTrain({ ...base, marketplace: [...candidates].reverse() });

    expect(p1.planSha256).toBe(p2.planSha256);
    expect(p1.planSha256).toBe(computePlanSha256(p1));

    const tampered = { ...p1, version: '9.9.9' };
    expect(verifyPlanSha256(tampered)).toBe(false);
  });
});

describe('release train breaking-change resolution & compatibility matrix', () => {
  it('auto-detects breaking changes from feat!: and BREAKING CHANGE: commits', () => {
    const plan = planReleaseTrain({
      channel: 'stable',
      version: '2.0.0',
      commit: COMMIT,
      marketplace: makeMarketplaceCandidates(),
      commits: [
        {
          sha: '1'.repeat(40),
          header: 'feat(platform)!: replace manifest schema',
          subject: 'replace manifest schema',
          scope: 'platform',
        },
        {
          sha: '2'.repeat(40),
          subject: 'update adapter interface',
          scope: '@kb-labs/adapters-fs',
          body: 'BREAKING CHANGE: drop legacy open() signature',
        },
      ],
    });

    expect(plan.compatibilityMatrix.upgradeClass).toBe('breaking-migration');
    const platformBreak = plan.breakingChanges.find((b) => b.target === 'platform');
    expect(platformBreak).toMatchObject({ breaking: true, source: 'commit' });
    const adapterBreak = plan.breakingChanges.find((b) => b.target === '@kb-labs/adapters-fs');
    expect(adapterBreak).toMatchObject({ breaking: true, source: 'commit' });

    const mindEntry = plan.compatibilityMatrix.entries.find((e) => e.target === '@kb-labs/mind');
    expect(mindEntry?.status).toBe('incompatible');
    const adapterEntry = plan.compatibilityMatrix.entries.find((e) => e.target === '@kb-labs/adapters-fs');
    expect(adapterEntry?.breaking).toBe(true);
    expect(adapterEntry?.status).toBe('requires-update');
  });

  it('promotes a release to breaking-migration via explicit --breaking and seals it into planSha256', () => {
    const basePlan = planReleaseTrain({
      channel: 'stable',
      version: '1.9.0',
      commit: COMMIT,
      marketplace: makeMarketplaceCandidates(),
      now: new Date('2026-12-22T12:00:00.000Z'),
    });

    const override = parseBreakingFlag('@kb-labs/adapters-fs:new storage contract');
    const breakingPlan = planReleaseTrain({
      channel: 'stable',
      version: '1.9.0',
      commit: COMMIT,
      marketplace: makeMarketplaceCandidates(),
      breakingChanges: [override],
      now: new Date('2026-12-22T12:00:00.000Z'),
    });

    expect(basePlan.compatibilityMatrix.upgradeClass).toBe('drop-in');
    expect(breakingPlan.compatibilityMatrix.upgradeClass).toBe('breaking-migration');
    expect(breakingPlan.planSha256).not.toBe(basePlan.planSha256);

    const entry = breakingPlan.compatibilityMatrix.entries.find((e) => e.target === '@kb-labs/adapters-fs');
    expect(entry).toMatchObject({
      breaking: true,
      status: 'requires-update',
      platformRange: '>=1.9.0',
    });
  });

  it('allows explicit --non-breaking to override a false-positive !: commit back to drop-in', () => {
    const plan = planReleaseTrain({
      channel: 'stable',
      version: '1.8.1',
      commit: COMMIT,
      marketplace: makeMarketplaceCandidates(),
      commits: [
        {
          sha: '3'.repeat(40),
          header: 'feat(@kb-labs/mind)!: internal refactor mislabeled as breaking',
          subject: 'internal refactor mislabeled as breaking',
          scope: '@kb-labs/mind',
        },
      ],
      breakingChanges: [
        {
          target: '@kb-labs/mind',
          breaking: false,
          reason: 'Confirmed backwards compatible',
        },
      ],
    });

    expect(plan.compatibilityMatrix.upgradeClass).toBe('drop-in');
    const override = plan.breakingChanges.find((b) => b.target === '@kb-labs/mind');
    expect(override).toMatchObject({ breaking: false, source: 'explicit' });
    const entry = plan.compatibilityMatrix.entries.find((e) => e.target === '@kb-labs/mind');
    expect(entry).toMatchObject({ breaking: false, status: 'compatible' });
  });
});
