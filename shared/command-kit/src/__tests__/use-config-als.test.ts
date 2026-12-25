import { afterEach, describe, expect, it, vi } from 'vitest';
import { platformContext } from '@kb-labs/plugin-contracts';
import { useConfig } from '../index.js';

describe('useConfig — ALS governed config & ADR-0052 plugins.<section>', () => {
  const g = globalThis as typeof globalThis & {
    __KB_EFFECTIVE_CONFIG__?: Record<string, unknown>;
    __KB_RAW_CONFIG__?: Record<string, unknown>;
    __KB_CONFIG_SECTION__?: string;
  };

  afterEach(() => {
    delete g.__KB_EFFECTIVE_CONFIG__;
    delete g.__KB_RAW_CONFIG__;
    delete g.__KB_CONFIG_SECTION__;
  });

  // case: S-417.4
  it('reads canonical plugins.<configSection> when falling back to loaded config', async () => {
    g.__KB_EFFECTIVE_CONFIG__ = {
      plugins: {
        commit: { llm: { temperature: 0.42 } },
      },
    };
    const cfg = await useConfig<{ llm: { temperature: number } }>('commit');
    expect(cfg).toEqual({ llm: { temperature: 0.42 } });
  });

  // case: S-418.3
  it('prefers execution-scoped platform.config inside platformContext over process globals', async () => {
    g.__KB_EFFECTIVE_CONFIG__ = {
      plugins: {
        commit: { llm: { temperature: 0.99 } },
      },
    };
    g.__KB_CONFIG_SECTION__ = 'wrong-section';

    const getConfig = vi.fn(async (productId?: string) => {
      if (productId === 'platform') {
        throw new Error('Config section forbidden');
      }
      return { llm: { temperature: 0.25 } };
    });

    await platformContext.run({ config: { getConfig, getRawConfig: vi.fn() } } as never, async () => {
      const cfg = await useConfig<{ llm: { temperature: number } }>();
      expect(cfg).toEqual({ llm: { temperature: 0.25 } });
      expect(getConfig).toHaveBeenCalledWith(undefined, undefined);
      await expect(useConfig('platform')).rejects.toThrow(/forbidden/i);
    });
  });
});
