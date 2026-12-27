import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestContext, type IDocumentDatabase } from '@kb-labs/sdk';
import { createInMemoryFinopsDb } from '../helpers/in-memory-db.js';

let mockDb: IDocumentDatabase;
let mockConfigError: Error | undefined;

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    useConfig: async () => {
      if (mockConfigError) throw mockConfigError;
      return {
        baseCurrency: 'USD',
        items: [
          {
            id: 'domain',
            name: 'example.dev',
            category: 'domain',
            amount: 12,
            currency: 'USD',
            cycle: 'yearly',
            nextDueDate: '2027-01-10',
          },
        ],
      };
    },
    useDocumentDatabase: () => mockDb,
  };
});

import statusCmd from '../../src/cli/commands/status.js';

describe('finops.status CLI command', () => {
  beforeEach(() => {
    mockDb = createInMemoryFinopsDb();
    mockConfigError = undefined;
  });

  it('returns monthly burn summary with exitCode 0', async () => {
    const ctx = createTestContext({ pluginId: '@kb-labs/finops', host: 'cli' });
    const res = await statusCmd.execute(ctx, { flags: {}, argv: [] } as never) as {
      exitCode: number;
      result: { baseCurrency: string; monthlyBurn: number };
    };

    expect(res.exitCode).toBe(0);
    expect(res.result.baseCurrency).toBe('USD');
    expect(res.result.monthlyBurn).toBe(1);
  });

  it('returns FINOPS_INTERNAL_ERROR envelope on failure', async () => {
    mockConfigError = new Error('status load failed');
    const ctx = createTestContext({ pluginId: '@kb-labs/finops', host: 'cli' });
    const res = await statusCmd.execute(ctx, { flags: {}, argv: [] } as never) as {
      exitCode: number;
      result: { ok: boolean; error: { code: string; message: string } };
    };

    expect(res.exitCode).toBe(1);
    expect(res.result.ok).toBe(false);
    expect(res.result.error.code).toBe('FINOPS_INTERNAL_ERROR');
    expect(res.result.error.message).toContain('status load failed');
  });
});
