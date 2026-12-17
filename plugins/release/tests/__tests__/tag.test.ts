import { describe, it, expect } from 'vitest';
import { buildReleaseTag, resolveReleaseTag, resolveFlowFromTag, DEFAULT_TAG_PATTERN } from '../../src/core/tag';
import type { ReleaseConfig } from '../../src/core/types';

describe('buildReleaseTag', () => {
  it('defaults to {flow}-v{version}', () => {
    expect(buildReleaseTag('platform', '2.105.0')).toBe('platform-v2.105.0');
    expect(buildReleaseTag('sdk', '3.2.0')).toBe('sdk-v3.2.0');
  });

  it('honors a custom tagPattern', () => {
    expect(buildReleaseTag('platform', '2.105.0', 'release/{flow}/{version}')).toBe('release/platform/2.105.0');
  });

  it('DEFAULT_TAG_PATTERN matches the documented default', () => {
    expect(DEFAULT_TAG_PATTERN).toBe('{flow}-v{version}');
  });
});

// case: S-377.1
it('classifies numbered RC tags independently of stable delivery', () => {
  const config = { flows: { platform: {} } };
  expect(resolveReleaseTag(config, 'platform-v1.2.3-rc.2')).toEqual({
    flowName: 'platform', stage: 'rc', version: '1.2.3', revision: 2,
  });
  expect(resolveReleaseTag(config, 'platform-v1.2.3')).toEqual({
    flowName: 'platform', stage: 'stable', version: '1.2.3',
  });
  expect(resolveReleaseTag(config, 'platform-v1.2.3-rc.0')).toBeNull();
});

// case: S-377.1
it('uses the complete custom pattern and validates semver', () => {
  const config = { flows: { platform: { tagPattern: 'release/{flow}/{version}/published' } } };
  expect(resolveReleaseTag(config, 'release/platform/1.2.3-rc.1/published')).toEqual({
    flowName: 'platform', stage: 'rc', version: '1.2.3', revision: 1,
  });
  expect(resolveReleaseTag(config, 'release/platform/1.2.3/published')).toEqual({
    flowName: 'platform', stage: 'stable', version: '1.2.3',
  });
  expect(resolveReleaseTag(config, 'release/platform/1.2.3+foo/published')).toBeNull();
  expect(resolveReleaseTag(config, 'release/platform/1.2.3-rc.1+foo/published')).toBeNull();
  expect(resolveReleaseTag(config, 'release/platform/01.2.3/published')).toBeNull();
  expect(resolveReleaseTag(config, 'release/platform/1.2.3-rc.01/published')).toBeNull();
});

describe('resolveFlowFromTag', () => {
  const config: ReleaseConfig = {
    flows: {
      platform: { packages: { exclude: ['@kb-labs/sdk'] } },
      sdk: { versioningStrategy: 'independent', packages: { include: ['@kb-labs/sdk'] } },
    },
  };

  // case: S-377.1
  it('does not resolve RC tags as stable releases', () => {
    expect(resolveFlowFromTag({ flows: { platform: {} } }, 'platform-v1.2.3-rc.1')).toBeNull();
  });

  it('resolves a lockstep-flow tag', () => {
    expect(resolveFlowFromTag(config, 'platform-v1.2.3')).toEqual({ flowName: 'platform', channel: 'stable' });
  });

  it('resolves an independent-flow tag', () => {
    expect(resolveFlowFromTag(config, 'sdk-v3.2.0')).toEqual({ flowName: 'sdk', channel: 'stable' });
  });

  it('never matches a binaries-style tag — binaries is not a release.flows entry', () => {
    expect(resolveFlowFromTag(config, 'v0.4.0-binaries')).toBeNull();
  });

  it('returns null for a tag matching no configured flow', () => {
    expect(resolveFlowFromTag(config, 'not-a-real-flow-v1.0.0')).toBeNull();
  });

  it('disambiguates flows whose names are prefixes of one another via the anchored regex', () => {
    const adversarial: ReleaseConfig = {
      flows: {
        core: { packages: { include: ['@kb-labs/core'] } },
        'core-utils': { packages: { include: ['@kb-labs/core-utils'] } },
      },
    };
    expect(resolveFlowFromTag(adversarial, 'core-v1.0.0')).toEqual({ flowName: 'core', channel: 'stable' });
    expect(resolveFlowFromTag(adversarial, 'core-utils-v1.0.0')).toEqual({ flowName: 'core-utils', channel: 'stable' });
  });

  it('returns null when config.flows is empty or missing', () => {
    expect(resolveFlowFromTag({}, 'platform-v1.0.0')).toBeNull();
  });
});
