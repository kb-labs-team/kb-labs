import { describe, expect, it } from 'vitest';
import { resolvePublishRegistry } from '../../src/core/channel.js';
import { resolveChannelDeliveryTarget, resolveDeliveryTargets } from '../../src/core/delivery-policy.js';

describe('release channel registry defaults', () => {
  // case: S-375.6
  it('publishes platform releases to the KB Labs registry on stable and canary channels', () => {
    expect(resolvePublishRegistry({}, 'stable')).toBe('https://npm.kblabs.ru');
    expect(resolvePublishRegistry({}, 'canary')).toBe('https://npm.kblabs.ru');
  });

  it('keeps explicit stable and canary registry overrides', () => {
    expect(resolvePublishRegistry({ registry: 'https://stable.example.test' }, 'stable'))
      .toBe('https://stable.example.test');
    expect(resolvePublishRegistry({ publish: { npmRegistry: 'https://canary.example.test' } }, 'canary'))
      .toBe('https://canary.example.test');
  });

  it('keeps canary delivery local and sends stable delivery to the npm public target', () => {
    const targets = resolveDeliveryTargets({}, 'platform');
    const canary = targets[resolveChannelDeliveryTarget('platform', 'canary')];
    expect(canary).toEqual({ registry: 'http://127.0.0.1:4873', kind: 'test' });
    const stable = targets[resolveChannelDeliveryTarget('platform', 'stable')];
    expect(stable).toEqual({ registry: 'https://registry.npmjs.org', kind: 'public' });
  });
});
