import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import {
  loadReleaseSettingsOverrides,
  resolveEffectiveReleaseSettings,
  saveReleaseSettingsOverrides,
  toReleaseConfigOverlay,
} from '../../src/core/settings-store.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeRoot(): string {
  const root = join(tmpdir(), `kb-rel-settings-${randomBytes(4).toString('hex')}`);
  tempDirs.push(root);
  mkdirSync(root, { recursive: true });
  return root;
}

describe('settings-store (S-466.1)', () => {
  // case: S-466.1
  it('returns null overrides when settings file does not exist', () => {
    const root = makeRoot();
    expect(loadReleaseSettingsOverrides(root)).toEqual({
      settings: null,
      updatedAt: null,
    });
  });

  // case: S-466.1
  it('persists settings atomically to .kb/release/settings.json and merges defaults -> config -> overrides', () => {
    const root = makeRoot();
    const saved = saveReleaseSettingsOverrides(root, {
      repository: 'acme/override-repo',
      platformPackage: '@acme/cli',
      promoteWorkflow: 'promote-prod.yml',
      channels: {
        stableTag: 'stable',
        canaryTag: 'next',
        requireApproval: true,
        requireSmokeBeforePromote: true,
      },
      reliability: {
        minSampleSize: 8,
        staleAfterHours: 12,
        maxSyncRuns: 45,
        maxJobDetailFetches: 20,
        cfrScope: 'all',
        eligibleRerunJobs: ['smoke-check'],
        workflowMappings: [
          {
            workflow: 'promote-prod.yml',
            operation: 'promote',
            track: 'platform',
            channel: 'stable',
          },
        ],
      },
    });

    const raw = JSON.parse(readFileSync(join(root, '.kb/release/settings.json'), 'utf-8'));
    expect(raw.schemaVersion).toBe('1.0');
    expect(raw.updatedAt).toBe(saved.updatedAt);

    const loaded = loadReleaseSettingsOverrides(root);
    expect(loaded.settings?.repository).toBe('acme/override-repo');

    const effective = resolveEffectiveReleaseSettings(root, {
      repository: 'acme/config-repo',
      controlPlane: {
        smokeWorkflow: 'smoke-from-config.yml',
      },
      publish: {
        stableTag: 'latest',
      },
    });

    expect(effective.settings.repository).toBe('acme/override-repo');
    expect(effective.settings.smokeWorkflow).toBe('smoke-from-config.yml');
    expect(effective.settings.channels.stableTag).toBe('stable');
    expect(effective.settings.reliability.cfrScope).toBe('all');
    expect(effective.settings.reliability.maxSyncRuns).toBe(45);
    expect(effective.updatedAt).toBe(saved.updatedAt);

    const overlay = toReleaseConfigOverlay(effective.settings);
    expect(overlay.repository).toBe('acme/override-repo');
    expect(overlay.controlPlane?.platformPackage).toBe('@acme/cli');
    expect(overlay.publish?.canaryTag).toBe('next');
    expect(overlay.reliability?.workflowMappings).toHaveLength(1);
  });

  // case: S-466.1
  it('merges config defaults cleanly when partial overrides file exists on disk', () => {
    const root = makeRoot();
    mkdirSync(join(root, '.kb/release'), { recursive: true });
    writeFileSync(
      join(root, '.kb/release/settings.json'),
      JSON.stringify({
        schemaVersion: '1.0',
        updatedAt: '2026-12-27T08:00:00.000Z',
        settings: {
          reliability: {
            cfrScope: 'all',
          },
        },
      }),
    );

    const effective = resolveEffectiveReleaseSettings(root, {
      repository: 'acme/config-repo',
      publish: { stableTag: 'release', canaryTag: 'beta' },
      reliability: {
        workflowMappings: [
          { workflow: 'ship.yml', operation: 'publish', track: 'npm' },
        ],
      },
    });

    expect(effective.settings.repository).toBe('acme/config-repo');
    expect(effective.settings.channels.stableTag).toBe('release');
    expect(effective.settings.channels.canaryTag).toBe('beta');
    expect(effective.settings.reliability.cfrScope).toBe('all');
    expect(effective.settings.reliability.workflowMappings).toHaveLength(1);
  });

  // case: S-466.1
  it('rejects snake_case and camelCase credential keys on save and load', () => {
    const root = makeRoot();
    expect(() =>
      saveReleaseSettingsOverrides(root, {
        repository: 'acme/repo',
        githubToken: 'not-allowed',
      } as never),
    ).toThrow(/githubToken/i);

    mkdirSync(join(root, '.kb/release'), { recursive: true });
    writeFileSync(
      join(root, '.kb/release/settings.json'),
      JSON.stringify({
        settings: { repository: 'acme/repo', npm_token: 'not-allowed' },
      }),
    );
    expect(() => loadReleaseSettingsOverrides(root)).toThrow(/npm_token/i);
  });
});
