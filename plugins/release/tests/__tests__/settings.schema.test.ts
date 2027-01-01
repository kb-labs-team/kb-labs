import { describe, expect, it } from 'vitest';
import {
  CfrScopeSchema,
  DiscoverWorkflowsRequestSchema,
  DiscoverWorkflowsResponseSchema,
  ReleaseSettingsResponseSchema,
  ReleaseSettingsSchema,
} from '../../src/contracts/schema/settings.schema.js';
import { manifest } from '../../src/manifest.js';

describe('settings.schema contracts (S-466.1)', () => {
  // case: S-466.1
  it('parses CfrScopeSchema with production and all options', () => {
    expect(CfrScopeSchema.parse('production')).toBe('production');
    expect(CfrScopeSchema.parse('all')).toBe('all');
    expect(() => CfrScopeSchema.parse('canary')).toThrow();
  });

  // case: S-466.1
  it('applies repo-agnostic defaults in ReleaseSettingsSchema', () => {
    const parsed = ReleaseSettingsSchema.parse({});
    expect(parsed.repository).toBeUndefined();
    expect(parsed.platformPackage).toBeUndefined();
    expect(parsed.channels).toEqual({
      stableTag: 'latest',
      canaryTag: 'canary',
      requireApproval: true,
      requireSmokeBeforePromote: false,
    });
    expect(parsed.reliability).toEqual({
      minSampleSize: 5,
      staleAfterHours: 24,
      maxSyncRuns: 60,
      maxJobDetailFetches: 15,
      cfrScope: 'production',
      eligibleRerunJobs: [],
      workflowMappings: [],
    });
  });

  // case: S-466.1
  it('validates repository format and numeric bounds', () => {
    expect(() => ReleaseSettingsSchema.parse({ repository: 'bad-repo' })).toThrow();
    expect(() =>
      ReleaseSettingsSchema.parse({ reliability: { minSampleSize: 0 } }),
    ).toThrow();
    expect(() =>
      ReleaseSettingsSchema.parse({ reliability: { maxSyncRuns: 101 } }),
    ).toThrow();
    expect(() =>
      ReleaseSettingsSchema.parse({ reliability: { staleAfterHours: 0 } }),
    ).toThrow();
  });

  // case: S-466.1
  it('validates ReleaseSettingsResponseSchema and discover-workflows schemas', () => {
    const res = ReleaseSettingsResponseSchema.parse({
      settings: ReleaseSettingsSchema.parse({ repository: 'acme/service' }),
      detectedRepo: 'acme/service',
      readiness: {
        githubAuthAvailable: true,
        documentDatabaseAvailable: false,
      },
      updatedAt: '2026-12-27T12:00:00.000Z',
      checksSummary: [{ id: 'typecheck', name: 'Typecheck', blocking: true }],
      flowsSummary: [{ id: 'app', tagPattern: 'app-v{version}', checksCount: 2 }],
    });
    expect(res.readiness.githubAuthAvailable).toBe(true);

    const req = DiscoverWorkflowsRequestSchema.parse({ repo: 'acme/service' });
    expect(req.repo).toBe('acme/service');
    expect(() => DiscoverWorkflowsRequestSchema.parse({ repo: 'invalid' })).toThrow();

    const discoverRes = DiscoverWorkflowsResponseSchema.parse({
      repo: 'acme/service',
      workflows: [
        {
          id: 42,
          name: 'Promote Stable',
          path: '.github/workflows/promote.yml',
          state: 'active',
          suggestedOperation: 'promote',
          suggestedTrack: 'platform',
          suggestedChannel: 'stable',
        },
      ],
    });
    expect(discoverRes.workflows).toHaveLength(1);
  });

  // case: S-375.1, S-377.1
  it('declares an ADR-0052 settings JSON Schema on manifest for configSection release', () => {
    expect(manifest.configSection).toBe('release');
    expect(manifest.settings?.schema).toMatchObject({
      type: 'object',
      additionalProperties: false,
      properties: {
        flows: {
          type: 'object',
          additionalProperties: {
            type: 'object',
            additionalProperties: false,
            properties: {
              platformRequires: { type: 'array' },
              platformMembers: { type: 'array' },
            },
          },
        },
      },
    });
  });
});
