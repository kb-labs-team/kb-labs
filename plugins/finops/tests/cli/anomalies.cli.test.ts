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
        budget: { monthlyLimit: 50, warnPct: 80 },
        items: [
          {
            id: 'vps-overdue',
            name: 'Overdue VPS',
            category: 'infra',
            amount: 60,
            currency: 'USD',
            cycle: 'monthly',
            nextDueDate: '2026-01-01',
            remindDays: [7],
          },
        ],
      };
    },
    useDocumentDatabase: () => mockDb,
  };
});

import anomaliesCmd from '../../src/cli/commands/anomalies.js';

describe('finops.anomalies CLI command', () => {
  beforeEach(() => {
    mockDb = createInMemoryFinopsDb();
    mockConfigError = undefined;
  });

  it('returns active anomalies for overdue renewals and exceeded budget', async () => {
    const ctx = createTestContext({ pluginId: '@kb-labs/finops', host: 'cli' });
    const res = await anomaliesCmd.execute(ctx, { flags: {}, argv: [] } as never) as {
      exitCode: number;
      result: { anomalies: Array<{ kind: string }> };
    };

    expect(res.exitCode).toBe(0);
    expect(res.result.anomalies.length).toBeGreaterThan(0);
    expect(res.result.anomalies.some((item) => item.kind === 'renewal_overdue' || item.kind === 'budget_exceeded')).toBe(true);
  });

  it('formats unexpected errors into FINOPS_INTERNAL_ERROR envelope', async () => {
    mockConfigError = new Error('config store offline');
    const ctx = createTestContext({ pluginId: '@kb-labs/finops', host: 'cli' });
    const res = await anomaliesCmd.execute(ctx, { flags: {}, argv: [] } as never) as {
      exitCode: number;
      result: { ok: boolean; error: { code: string; message: string } };
    };

    expect(res.exitCode).toBe(1);
    expect(res.result.ok).toBe(false);
    expect(res.result.error.code).toBe('FINOPS_INTERNAL_ERROR');
    expect(res.result.error.message).toContain('config store offline');
  });
});
