import { describe, expect, it, vi, beforeEach } from 'vitest';

const mockUseConfig = vi.fn();
vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    useConfig: (...args: unknown[]) => mockUseConfig(...args),
  };
});

import { loadFinopsConfig } from '../src/core/config-loader.js';

describe('loadFinopsConfig', () => {
  beforeEach(() => {
    mockUseConfig.mockReset();
  });

  it('reads direct finops section when returned by useConfig("finops")', async () => {
    mockUseConfig.mockImplementation(async (section?: string) => {
      if (section === 'finops') {
        return { baseCurrency: 'EUR', items: [] };
      }
      return undefined;
    });
    const cfg = await loadFinopsConfig();
    expect(cfg.baseCurrency).toBe('EUR');
    expect(mockUseConfig).toHaveBeenCalledWith('finops');
  });

  it('falls back to plugins.finops when useConfig("finops") is empty', async () => {
    mockUseConfig.mockImplementation(async (section?: string) => {
      if (section === 'plugins') {
        return {
          finops: {
            baseCurrency: 'USD',
            items: [{ id: 'vps', name: 'VPS', amount: 10, nextDueDate: '2027-01-10' }],
          },
        };
      }
      return undefined;
    });
    const cfg = await loadFinopsConfig();
    expect(cfg.items).toHaveLength(1);
    expect(cfg.items[0]?.id).toBe('vps');
  });
});
