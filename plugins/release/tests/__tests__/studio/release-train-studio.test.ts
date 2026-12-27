import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { MarketplaceCandidateInput } from '../../../src/contracts/schema/train.schema.js';
import {
  planReleaseTrain,
  sha256Hex,
  verifyApprovalBinding,
} from '../../../src/core/train/index.js';
import {
  ACTIVE_TRAIN_STORAGE_KEY,
  TRACK_DISPLAY_LABELS,
  TRAIN_STEPS,
  applyBreakingOverride,
  buildChangelogQueryString,
  buildRollbackPreview,
  computeLiveCompatibility,
  createBrowserApprovalBinding,
  getApprovalBlockerReason,
  isApprovalReady,
  readPersistedTrainId,
  resolveTrainStepIndex,
  suggestNextVersions,
  validateScopeInput,
  writePersistedTrainId,
  type StorageLike,
} from '../../../src/studio/components/train/train-logic.js';

const COMMIT = 'a'.repeat(40);
const SHA_A = sha256Hex('pkg-a');
const SHA_B = sha256Hex('pkg-b');
const SHA_B_PREV = sha256Hex('pkg-b-prev');

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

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

function makePlan(overrides: Parameters<typeof planReleaseTrain>[0] = { channel: 'stable', version: '1.8.0', commit: COMMIT }) {
  return planReleaseTrain({
    sdkVersion: '1.8.0',
    marketplace: makeMarketplaceCandidates(),
    previousPointers: {
      'platform.stable': '1.7.9',
      'native.macos': '1.7.9',
    },
    now: new Date('2026-12-22T12:00:00.000Z'),
    ...overrides,
  });
}

describe('3-step Unified Release Train stepper state & refresh persistence', () => {
  it('defines the 3-step release train sequence and resolves current & legacy URL step keys safely', () => {
    expect(TRAIN_STEPS.map((s) => s.key)).toEqual(['plan', 'verify', 'ship']);
    expect(resolveTrainStepIndex('scope')).toBe(0);
    expect(resolveTrainStepIndex('plan')).toBe(0);
    expect(resolveTrainStepIndex('verify')).toBe(1);
    expect(resolveTrainStepIndex('changelog')).toBe(1);
    expect(resolveTrainStepIndex('rehearsal')).toBe(1);
    expect(resolveTrainStepIndex('ship')).toBe(2);
    expect(resolveTrainStepIndex('approval')).toBe(2);
    expect(resolveTrainStepIndex('execution')).toBe(2);
    expect(resolveTrainStepIndex('unknown-step')).toBe(0);
    expect(resolveTrainStepIndex(null)).toBe(0);
  });

  it('persists and restores active trainId via URL query param and sessionStorage fallback', () => {
    const storage = createMemoryStorage();
    writePersistedTrainId('platform-1.8.0-canary.42-aaaaaaa', storage);

    expect(storage.getItem(ACTIVE_TRAIN_STORAGE_KEY)).toBe('platform-1.8.0-canary.42-aaaaaaa');
    expect(readPersistedTrainId(new URLSearchParams(''), storage)).toBe('platform-1.8.0-canary.42-aaaaaaa');
    expect(readPersistedTrainId(new URLSearchParams('trainId=platform-1.9.0-bbbbbbb'), storage)).toBe(
      'platform-1.9.0-bbbbbbb',
    );

    writePersistedTrainId('', storage);
    expect(readPersistedTrainId(new URLSearchParams(''), storage)).toBe('');
  });

  it('validates channel SemVer invariants matching the backend planner', () => {
    expect(validateScopeInput({ channel: 'canary', version: '1.8.0-canary.1' })).toBeNull();
    expect(validateScopeInput({ channel: 'canary', version: '1.8.0' })).toMatch(/prerelease/i);
    expect(validateScopeInput({ channel: 'stable', version: '1.8.0' })).toBeNull();
    expect(validateScopeInput({ channel: 'stable', version: '1.8.0-canary.1' })).toMatch(/cannot use a prerelease/i);
    expect(validateScopeInput({ channel: 'stable', version: '1.8.0', commit: 'abc' })).toMatch(/7 and 64/);
  });
});

describe('one-click Breaking / Non-Breaking toggles & live Compatibility Matrix', () => {
  it('promotes drop-in → breaking-migration immediately when toggling a target to breaking', () => {
    const plan = makePlan();
    const initial = computeLiveCompatibility(plan, []);
    expect(initial.compatibilityMatrix.upgradeClass).toBe('drop-in');
    expect(initial.hasPendingOverrides).toBe(false);

    const overrides = applyBreakingOverride([], {
      target: '@kb-labs/adapters-fs',
      breaking: true,
      reason: 'New storage contract',
      migrationHint: 'Upgrade config to storage.v2',
    });
    const updated = computeLiveCompatibility(plan, overrides);

    expect(updated.compatibilityMatrix.upgradeClass).toBe('breaking-migration');
    expect(updated.hasPendingOverrides).toBe(true);
    const fsRow = updated.compatibilityMatrix.entries.find((e) => e.target === '@kb-labs/adapters-fs');
    expect(fsRow).toMatchObject({
      breaking: true,
      status: 'requires-update',
      platformRange: '>=1.8.0',
      migrationHint: 'Upgrade config to storage.v2',
    });
    const mindRow = updated.compatibilityMatrix.entries.find((e) => e.target === '@kb-labs/mind');
    expect(mindRow).toMatchObject({
      breaking: false,
      status: 'compatible',
    });
  });

  it('reverts breaking-migration → drop-in when overriding a commit-detected breaking change to non-breaking', () => {
    const plan = makePlan({
      channel: 'stable',
      version: '1.8.1',
      commit: COMMIT,
      commits: [
        {
          sha: '1'.repeat(40),
          header: 'feat(@kb-labs/mind)!: internal refactor',
          subject: 'internal refactor',
          scope: '@kb-labs/mind',
        },
      ],
    });
    expect(plan.compatibilityMatrix.upgradeClass).toBe('breaking-migration');

    const overrides = applyBreakingOverride([], {
      target: '@kb-labs/mind',
      breaking: false,
      reason: 'Confirmed backwards compatible',
    });
    const updated = computeLiveCompatibility(plan, overrides);

    expect(updated.compatibilityMatrix.upgradeClass).toBe('drop-in');
    expect(updated.hasPendingOverrides).toBe(true);
    const mindRow = updated.compatibilityMatrix.entries.find((e) => e.target === '@kb-labs/mind');
    expect(mindRow).toMatchObject({
      breaking: false,
      status: 'compatible',
    });
  });

  it('marks incompatible Marketplace packages when platform is toggled breaking', () => {
    const plan = makePlan({
      channel: 'stable',
      version: '2.0.0',
      commit: COMMIT,
    });
    const overrides = applyBreakingOverride([], {
      target: 'platform',
      breaking: true,
      reason: 'Manifest v4 required',
    });
    const updated = computeLiveCompatibility(plan, overrides);

    expect(updated.compatibilityMatrix.upgradeClass).toBe('breaking-migration');
    const platformRow = updated.compatibilityMatrix.entries.find((e) => e.target === 'platform');
    expect(platformRow?.status).toBe('requires-update');
    const mindRow = updated.compatibilityMatrix.entries.find((e) => e.target === '@kb-labs/mind');
    expect(mindRow?.status).toBe('incompatible');
    expect(mindRow?.migrationHint).toMatch(/Upgrade @kb-labs\/mind/);
  });

  it('encodes breaking and non-breaking overrides into changelog REST query string', () => {
    const qs = buildChangelogQueryString({
      overrides: [
        { target: 'platform', breaking: true, reason: 'new manifest' },
        { target: '@kb-labs/mind', breaking: false },
      ],
      locale: 'en',
      useLlm: true,
    });
    const parsed = new URLSearchParams(qs);
    expect(parsed.get('locale')).toBe('en');
    expect(parsed.get('useLlm')).toBe('true');
    expect(parsed.getAll('breaking')).toEqual(['platform:new manifest']);
    expect(parsed.getAll('nonBreaking')).toEqual(['@kb-labs/mind']);
  });
});

describe('approval gate binding to planSha256 & rollback preview', () => {
  it('keeps approval disabled until explicitly confirmed against the exact sealed planSha256 and resets on plan/toggle changes', async () => {
    const plan = makePlan();

    // Unconfirmed initially
    expect(
      isApprovalReady({
        plan,
        hasPendingOverrides: false,
        approvedBy: 'kirill@kblabs.dev',
        confirmedPlanSha256: null,
      }),
    ).toBe(false);

    // Missing operator identity
    expect(
      isApprovalReady({
        plan,
        hasPendingOverrides: false,
        approvedBy: '   ',
        confirmedPlanSha256: plan.planSha256,
      }),
    ).toBe(false);

    // Confirmed against exact planSha256
    expect(
      isApprovalReady({
        plan,
        hasPendingOverrides: false,
        approvedBy: 'kirill@kblabs.dev',
        confirmedPlanSha256: plan.planSha256,
      }),
    ).toBe(true);

    // Blocked as soon as breaking-change overrides differ from sealed plan
    expect(
      isApprovalReady({
        plan,
        hasPendingOverrides: true,
        approvedBy: 'kirill@kblabs.dev',
        confirmedPlanSha256: plan.planSha256,
      }),
    ).toBe(false);
    expect(
      getApprovalBlockerReason({
        plan,
        hasPendingOverrides: true,
        approvedBy: 'kirill@kblabs.dev',
        confirmedPlanSha256: plan.planSha256,
      }),
    ).toMatch(/Re-seal/);

    // Invalidated when planSha256 changes after re-seal
    const resealedPlan = makePlan({
      channel: 'stable',
      version: '1.8.0',
      commit: COMMIT,
      breakingChanges: [{ target: '@kb-labs/adapters-fs', breaking: true, reason: 'Contract change' }],
    });
    expect(resealedPlan.planSha256).not.toBe(plan.planSha256);
    expect(
      isApprovalReady({
        plan: resealedPlan,
        hasPendingOverrides: false,
        approvedBy: 'kirill@kblabs.dev',
        confirmedPlanSha256: plan.planSha256,
      }),
    ).toBe(false);

    // Browser approval binding passes backend verifyApprovalBinding cryptographically
    const browserApproval = await createBrowserApprovalBinding(resealedPlan, 'kirill@kblabs.dev');
    expect(() => verifyApprovalBinding(resealedPlan, browserApproval)).not.toThrow();
  });

  it('builds rollback preview restoring previous pointers while preserving immutable published versions', () => {
    const plan = makePlan();
    const preview = buildRollbackPreview(plan);

    expect(preview.pointers).toEqual([
      { pointer: 'native.macos', restoreTo: '1.7.9', currentVersion: '1.8.0' },
      { pointer: 'platform.stable', restoreTo: '1.7.9', currentVersion: '1.8.0' },
    ]);
    expect(preview.preservedVersions.some((v) => v.track === 'platform' && v.version === '1.8.0')).toBe(true);
    expect(preview.preservedVersions.some((v) => v.track === 'images')).toBe(true);
    expect(preview.preservedVersions.some((v) => v.track === 'native')).toBe(true);
    expect(
      preview.preservedVersions.some((v) => v.track === 'marketplace' && v.target === '@kb-labs/adapters-fs'),
    ).toBe(true);
    // Reused unchanged pin is not listed as newly published
    expect(
      preview.preservedVersions.some((v) => v.track === 'marketplace' && v.target === '@kb-labs/mind'),
    ).toBe(false);
  });

  // case: S-407.5
  it('provides SemVer next-version suggestions, neutral track labels, and EN/RU locale parity', () => {
    expect(suggestNextVersions('2.122.0', 'canary')).toEqual([
      { kind: 'canary-patch', label: 'Patch canary', version: '2.122.1-canary.1' },
      { kind: 'canary-minor', label: 'Minor canary', version: '2.123.0-canary.1' },
    ]);
    expect(suggestNextVersions('2.122.0', 'stable')).toEqual([
      { kind: 'patch', label: 'Patch', version: '2.122.1' },
      { kind: 'minor', label: 'Minor', version: '2.123.0' },
      { kind: 'major', label: 'Major', version: '3.0.0' },
    ]);
    expect(suggestNextVersions(undefined, 'canary').map((s) => s.version)).toEqual([
      '0.1.0-canary.1',
      '1.0.0-canary.1',
    ]);
    expect(suggestNextVersions(undefined, 'stable').map((s) => s.version)).toEqual([
      '0.1.0',
      '1.0.0',
    ]);

    for (const label of Object.values(TRACK_DISPLAY_LABELS)) {
      expect(label).not.toMatch(/GHCR|KB Labs|macOS Native Studio/i);
    }

    const pluginRoot = resolve(__dirname, '../../..');
    const en = JSON.parse(readFileSync(resolve(pluginRoot, 'locales/en.json'), 'utf8')) as { ui: Record<string, string> };
    const ru = JSON.parse(readFileSync(resolve(pluginRoot, 'locales/ru.json'), 'utf8')) as { ui: Record<string, string> };
    const enKeys = Object.keys(en.ui).filter((k) => k.startsWith('train.') || k.startsWith('versions.')).sort();
    const ruKeys = Object.keys(ru.ui).filter((k) => k.startsWith('train.') || k.startsWith('versions.')).sort();
    expect(ruKeys).toEqual(enKeys);
  });
});
