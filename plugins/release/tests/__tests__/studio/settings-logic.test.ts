import { describe, expect, it } from 'vitest';
import {
  addRerunJobPattern,
  areSettingsDraftsEqual,
  mergeDiscoveredWorkflows,
  normalizeSettingsPayload,
  toSettingsDraft,
  validateSettingsDraft,
} from '../../../src/studio/components/settings-logic.js';
import type { ReleaseSettings } from '../../../src/contracts/schema/settings.schema.js';

const BASE_SETTINGS: ReleaseSettings = {
  repository: 'acme/demo',
  platformPackage: '@acme/platform',
  promoteWorkflow: 'promote.yml',
  smokeWorkflow: 'smoke.yml',
  candidateWorkflow: 'candidate.yml',
  channels: {
    stableTag: 'latest',
    canaryTag: 'canary',
    requireApproval: true,
    requireSmokeBeforePromote: false,
  },
  reliability: {
    minSampleSize: 5,
    staleAfterHours: 24,
    maxSyncRuns: 60,
    maxJobDetailFetches: 40,
    cfrScope: 'production',
    eligibleRerunJobs: ['smoke-test'],
    workflowMappings: [
      { workflow: 'release.yml', operation: 'publish', track: 'npm', channel: 'stable' },
    ],
  },
};

describe('settings-logic pure helpers (S-466.1)', () => {
  it('round-trips draft conversion, equality detection, and whitespace normalization without secrets', () => {
    const draft = toSettingsDraft(BASE_SETTINGS);
    expect(areSettingsDraftsEqual(draft, toSettingsDraft(BASE_SETTINGS))).toBe(true);

    const modified = { ...draft, repository: '  acme/other  ' };
    expect(areSettingsDraftsEqual(modified, draft)).toBe(false);
    expect(normalizeSettingsPayload(modified).repository).toBe('acme/other');
  });

  it('validates repository slug, required tags, and numeric ranges', () => {
    const validDraft = toSettingsDraft(BASE_SETTINGS);
    expect(validateSettingsDraft(validDraft)).toEqual({});

    const invalid = {
      ...validDraft,
      repository: 'not-a-slug',
      stableTag: '   ',
      canaryTag: '',
      minSampleSize: 0,
      staleAfterHours: 999,
      maxSyncRuns: 2,
      maxJobDetailFetches: 150,
    };
    const errors = validateSettingsDraft(invalid);
    expect(errors.repository).toBe('settings.validation.repository');
    expect(errors.stableTag).toBe('settings.validation.required');
    expect(errors.canaryTag).toBe('settings.validation.required');
    expect(errors.minSampleSize).toBe('settings.validation.range1to100');
    expect(errors.staleAfterHours).toBe('settings.validation.range1to720');
    expect(errors.maxSyncRuns).toBe('settings.validation.range5to100');
    expect(errors.maxJobDetailFetches).toBe('settings.validation.range0to100');
  });

  it('merges discovered GitHub workflows without duplicating existing rows', () => {
    const existing = toSettingsDraft(BASE_SETTINGS).workflowMappings;
    const merged = mergeDiscoveredWorkflows(existing, [
      {
        id: 1,
        name: 'Release',
        path: '.github/workflows/release.yml',
        state: 'active',
        suggestedOperation: 'publish',
        suggestedTrack: 'npm',
        suggestedChannel: 'stable',
      },
      {
        id: 2,
        name: 'Canary Smoke',
        path: '.github/workflows/canary-smoke.yml',
        state: 'active',
        suggestedOperation: 'smoke',
        suggestedTrack: 'platform',
        suggestedChannel: 'canary',
      },
    ]);
    expect(merged).toHaveLength(2);
    expect(merged[1]).toMatchObject({
      workflow: 'canary-smoke.yml',
      operation: 'smoke',
      track: 'platform',
      channel: 'canary',
    });
  });

  it('adds unique rerun job patterns case-insensitively and ignores blanks', () => {
    expect(addRerunJobPattern(['smoke-test'], '   ')).toEqual(['smoke-test']);
    expect(addRerunJobPattern(['smoke-test'], 'SMOKE-TEST')).toEqual(['smoke-test']);
    expect(addRerunJobPattern(['smoke-test'], 'verify-pack')).toEqual(['smoke-test', 'verify-pack']);
  });
});
