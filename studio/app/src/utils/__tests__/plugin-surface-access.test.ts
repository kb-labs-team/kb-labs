import { describe, expect, it } from 'vitest';
import type { StudioPluginEntryV2 } from '@kb-labs/plugin-contracts';
import { canOpenPluginSurface } from '../plugin-access';

const pluginFixture: StudioPluginEntryV2 = {
  pluginId: '@kb-labs/sample',
  remoteName: 'samplePlugin',
  remoteEntryUrl: '/plugins/@kb-labs/sample/widgets/remoteEntry.js',
  pages: [],
  menus: [],
  surfaces: [
    {
      id: 'summary',
      entry: './SummarySurface',
      placement: 'inline',
      propsVersion: 1,
      requiredPermissions: ['read-summary'],
    },
    {
      id: 'public-card',
      entry: './PublicCard',
      placement: 'both',
      propsVersion: 1,
    },
  ],
};

describe('canOpenPluginSurface', () => {
  // case: S-495.2
  it('fails closed for missing surfaces', () => {
    expect(canOpenPluginSurface(pluginFixture, 'does-not-exist', new Set(['*']))).toBe(false);
  });

  it('requires Tier-1 plugin access and short Tier-2 capability slug', () => {
    expect(canOpenPluginSurface(pluginFixture, 'summary', new Set(['plugin:@kb-labs/sample:read-summary']))).toBe(false);
    expect(canOpenPluginSurface(pluginFixture, 'summary', new Set(['plugin:@kb-labs/sample:access']))).toBe(false);
    expect(canOpenPluginSurface(
      pluginFixture,
      'summary',
      new Set(['plugin:@kb-labs/sample:access', 'plugin:@kb-labs/sample:read-summary']),
    )).toBe(true);
  });

  it('allows wildcard permission and checks Tier-1 for surfaces without extra permissions', () => {
    expect(canOpenPluginSurface(pluginFixture, 'summary', new Set(['*']))).toBe(true);
    expect(canOpenPluginSurface(
      pluginFixture,
      'public-card',
      new Set(['plugin:@kb-labs/sample:access']),
    )).toBe(true);
    expect(canOpenPluginSurface(
      pluginFixture,
      'public-card',
      new Set(['plugin:@kb-labs/other:access']),
    )).toBe(false);
    expect(canOpenPluginSurface(pluginFixture, 'public-card', new Set())).toBe(false);
  });
});
