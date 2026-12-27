import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestContext, type IDocumentDatabase } from '@kb-labs/sdk';
import { createInMemoryFinopsDb } from '../helpers/in-memory-db.js';

let mockDb: IDocumentDatabase;

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    useConfig: async () => ({
      baseCurrency: 'USD',
      items: [
        {
          id: 'vps-prod',
          name: 'Prod VPS',
          category: 'infra',
          amount: 25,
          currency: 'USD',
          cycle: 'monthly',
          nextDueDate: '2026-01-01',
        },
      ],
    }),
    useDocumentDatabase: () => mockDb,
  };
});

import paidCmd from '../../src/cli/commands/paid.js';

describe('finops.paid CLI command', () => {
  beforeEach(() => {
    mockDb = createInMemoryFinopsDb();
  });

  it('rejects missing or blank --id with FINOPS_ITEM_NOT_FOUND', async () => {
    const ctx = createTestContext({ pluginId: '@kb-labs/finops', host: 'cli' });
    const res = await paidCmd.execute(ctx, { flags: { id: '   ' }, argv: [] } as never) as {
      exitCode: number;
      result: { ok: boolean; error: { code: string; message: string } };
    };

    expect(res.exitCode).toBe(1);
    expect(res.result.ok).toBe(false);
    expect(res.result.error.code).toBe('FINOPS_ITEM_NOT_FOUND');
    expect(res.result.error.message).toContain('--id');
  });

  it('records payment and advances nextDueDate for a known item', async () => {
    const ctx = createTestContext({ pluginId: '@kb-labs/finops', host: 'cli' });
    const res = await paidCmd.execute(ctx, {
      flags: { id: 'vps-prod', amount: 30, note: 'invoice-101' },
      argv: [],
    } as never) as {
      exitCode: number;
      result: { record: { itemId: string; amount: number; nextDueDate: string; note?: string } };
    };

    expect(res.exitCode).toBe(0);
    expect(res.result.record.itemId).toBe('vps-prod');
    expect(res.result.record.amount).toBe(30);
    expect(res.result.record.nextDueDate).toBe('2026-02-01');
    expect(res.result.record.note).toBe('invoice-101');
  });

  it('returns FINOPS_ITEM_NOT_FOUND when item ID is unknown', async () => {
    const ctx = createTestContext({ pluginId: '@kb-labs/finops', host: 'cli' });
    const res = await paidCmd.execute(ctx, { flags: { id: 'missing-id' }, argv: [] } as never) as {
      exitCode: number;
      result: { ok: boolean; error: { code: string } };
    };

    expect(res.exitCode).toBe(1);
    expect(res.result.ok).toBe(false);
    expect(res.result.error.code).toBe('FINOPS_ITEM_NOT_FOUND');
  });
});
