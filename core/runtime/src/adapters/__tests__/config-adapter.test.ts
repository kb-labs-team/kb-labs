import { afterEach, describe, expect, it } from 'vitest';
import { ConfigAdapter } from '../config-adapter.js';

afterEach(() => {
  delete globalThis.__KB_RAW_CONFIG__;
  delete globalThis.__KB_EFFECTIVE_CONFIG__;
});

describe('ConfigAdapter', () => {
  it('reads product configuration from the active profile only', async () => {
    globalThis.__KB_RAW_CONFIG__ = {
      knowledge: { source: 'legacy' },
      profiles: [{ id: 'default', products: { mind: { source: 'profile' } } }],
    };

    await expect(new ConfigAdapter().getConfig('mind')).resolves.toEqual({ source: 'profile' });

    globalThis.__KB_RAW_CONFIG__ = { knowledge: { source: 'legacy' } };
    await expect(new ConfigAdapter().getConfig('mind')).resolves.toBeUndefined();
  });

  // case: S-417.4
  it('prefers canonical plugins.<configSection> from ADR-0052', async () => {
    globalThis.__KB_EFFECTIVE_CONFIG__ = {
      plugins: { commit: { llm: { temperature: 0.42 } } },
      profiles: [{ id: 'default', products: { commit: { llm: { temperature: 0.9 } } } }],
    };

    await expect(new ConfigAdapter().getConfig('commit')).resolves.toEqual({
      llm: { temperature: 0.42 },
    });
  });
});
