import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PLATFORM_PACKAGE,
  DEFAULT_RELEASE_REPO,
  resolvePlatformPackage,
  resolveReleaseRepo,
  buildCompatibilityMatrix,
  classifyCompatibilityMatrix,
  renderCompatibilityMatrixMarkdown,
  renderReleasePrBody,
} from '../../src/core/index.js';
import {
  buildChangelogFooter,
  DEFAULT_RELEASE_BRANDING,
} from '../../src/changelog/formatters/llm-markdown.js';

describe('universal release config and CompatibilityMatrix classification (S-408.1, S-408.2)', () => {
  it('falls back to backwards-compatible defaults when release config omits universal fields', () => {
    expect(resolveReleaseRepo()).toBe(DEFAULT_RELEASE_REPO);
    expect(resolveReleaseRepo({})).toBe('kb-labs-team/kb-labs');
    expect(resolvePlatformPackage()).toBe(DEFAULT_PLATFORM_PACKAGE);
    expect(resolvePlatformPackage({})).toBe('@kb-labs/cli-bin');

    const enFooter = buildChangelogFooter('en');
    expect(enFooter).toContain(DEFAULT_RELEASE_BRANDING.toolName);
    expect(enFooter).toContain(DEFAULT_RELEASE_BRANDING.toolUrl);
    expect(enFooter).toContain(DEFAULT_RELEASE_BRANDING.productName);
  });

  it('prefers configured repository, controlPlane, and branding overrides', () => {
    expect(resolveReleaseRepo({ repository: 'acme/platform' })).toBe('acme/platform');
    expect(
      resolveReleaseRepo({
        repository: 'acme/platform',
        controlPlane: { repository: 'acme/release-control', platformPackage: '@acme/cli' },
      }),
    ).toBe('acme/release-control');
    expect(
      resolvePlatformPackage({ controlPlane: { platformPackage: '@acme/cli' } }),
    ).toBe('@acme/cli');

    const customFooter = buildChangelogFooter('en', {
      productName: 'Acme Suite',
      toolName: 'acme-release',
      toolUrl: 'https://acme.example/release',
      licenseLine: 'Apache-2.0',
    });
    expect(customFooter).toContain('acme-release');
    expect(customFooter).toContain('https://acme.example/release');
    expect(customFooter).toContain('Acme Suite');
    expect(customFooter).toContain('Apache-2.0');
    expect(customFooter).not.toContain('KB Labs');
  });

  it('classifies non-breaking matrix as compatible while preserving upgradeClass=drop-in', () => {
    const matrix = buildCompatibilityMatrix({
      platformVersion: '2.122.0',
      sdkVersion: '2.122.0',
      images: ['img-1'],
      nativeAssetsVersion: '2.122.0',
      marketplace: [],
      breakingChanges: [],
    });

    expect(matrix.upgradeClass).toBe('drop-in');
    expect(matrix.classification).toBe('compatible');
    expect(classifyCompatibilityMatrix(matrix)).toBe('compatible');

    const md = renderCompatibilityMatrixMarkdown(matrix);
    expect(md).toContain('**Classification:** `compatible`');

    const prBody = renderReleasePrBody({
      version: '2.122.0',
      channel: 'stable',
      compatibilityMatrix: matrix,
      trainId: 'platform-2.122.0-abcdef1',
      commit: 'a'.repeat(40),
      planSha256: 'b'.repeat(64),
      changelogSha256: 'c'.repeat(64),
      workflowName: 'release-platform',
    });
    expect(DEFAULT_RELEASE_BRANDING.toolUrl).toBe('https://kblabs.ru');
    expect(prBody).toContain('Orchestrated by [**KB Labs Platform**](https://kblabs.ru)');
    expect(prBody).toContain('release-platform');
    expect(prBody).toContain('**Train ID:** `platform-2.122.0-abcdef1`');
    expect(prBody).toContain(`**Plan SHA-256:** \`${'b'.repeat(64)}\``);
    expect(prBody).toContain(`**Changelog SHA-256:** \`${'c'.repeat(64)}\``);
    expect(prBody).toContain('**Compatible Update** (`compatible`)');
    expect(prBody).toContain('@kb-labs/release');
  });

  it('classifies matrix with any breaking target as breaking-migration and renders migration notes', () => {
    const matrix = buildCompatibilityMatrix({
      platformVersion: '3.0.0',
      sdkVersion: '3.0.0',
      images: ['img-1'],
      nativeAssetsVersion: '3.0.0',
      marketplace: [],
      breakingChanges: [
        {
          target: 'platform',
          breaking: true,
          source: 'explicit',
          reason: 'Removed deprecated v1 config schema',
          migrationHint: 'Run kb config migrate',
        },
      ],
    });

    expect(matrix.upgradeClass).toBe('breaking-migration');
    expect(matrix.classification).toBe('breaking-migration');
    expect(classifyCompatibilityMatrix(matrix)).toBe('breaking-migration');

    const prBody = renderReleasePrBody({
      version: '3.0.0',
      channel: 'stable',
      compatibilityMatrix: matrix,
      breakingChanges: [
        {
          target: 'platform',
          breaking: true,
          source: 'explicit',
          reason: 'Removed deprecated v1 config schema',
          migrationHint: 'Run kb config migrate',
        },
      ],
      branding: { productName: 'KB Labs Platform' },
    });
    expect(prBody).toContain('**Breaking Migration** (`breaking-migration`)');
    expect(prBody).toContain('Run kb config migrate');
    expect(prBody).toContain('**Classification:** `breaking-migration`');
    expect(prBody).toContain('@kb-labs/release');
  });

  it('derives classification cleanly for legacy matrices without the classification field', () => {
    expect(
      classifyCompatibilityMatrix({
        platformVersion: '2.0.0',
        upgradeClass: 'drop-in',
        entries: [],
      }),
    ).toBe('compatible');

    expect(
      classifyCompatibilityMatrix({
        platformVersion: '3.0.0',
        upgradeClass: 'breaking-migration',
        entries: [],
      }),
    ).toBe('breaking-migration');
  });
});
