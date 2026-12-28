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
            id: 'soon-item',
            name: 'Soon Renewal',
            category: 'domain',
            amount: 12,
            currency: 'USD',
            cycle: 'yearly',
            nextDueDate: '2026-01-01',
          },
          {
            id: 'far-item',
            name: 'Far Renewal',
            category: 'domain',
            amount: 20,
            currency: 'USD',
            cycle: 'yearly',
            nextDueDate: '2099-12-31',
          },
          {
            id: 'disabled-item',
            name: 'Disabled Renewal',
            category: 'domain',
            amount: 5,
            currency: 'USD',
            cycle: 'yearly',
            nextDueDate: '2026-01-01',
            enabled: false,
          },
        ],
      };
    },
    useDocumentDatabase: () => mockDb,
  };
});

import dueCmd from '../../src/cli/commands/due.js';

describe('finops.due CLI command', () => {
  beforeEach(() => {
    mockDb = createInMemoryFinopsDb();
    mockConfigError = undefined;
  });

  it('lists all renewals without --days and filters enabled items when --days is set', async () => {
    const ctx = createTestContext({ pluginId: '@kb-labs/finops', host: 'cli' });

    const allRes = await dueCmd.execute(ctx, { flags: {}, argv: [] } as never) as {
      exitCode: number;
      result: { items: Array<{ id: string }> };
    };
    expect(allRes.exitCode).toBe(0);
    expect(allRes.result.items).toHaveLength(3);

    const filteredRes = await dueCmd.execute(ctx, { flags: { days: 30 }, argv: [] } as never) as {
      exitCode: number;
      result: { items: Array<{ id: string }> };
    };
    expect(filteredRes.exitCode).toBe(0);
    expect(filteredRes.result.items.map((item) => item.id)).toEqual(['soon-item']);
  });

  it('returns FINOPS_INTERNAL_ERROR envelope on unexpected failure', async () => {
    mockConfigError = new Error('config unreadable');
    const ctx = createTestContext({ pluginId: '@kb-labs/finops', host: 'cli' });
    const res = await dueCmd.execute(ctx, { flags: {}, argv: [] } as never) as {
      exitCode: number;
      result: { ok: boolean; error: { code: string; message: string } };
    };

    expect(res.exitCode).toBe(1);
    expect(res.result.ok).toBe(false);
    expect(res.result.error.code).toBe('FINOPS_INTERNAL_ERROR');
    expect(res.result.error.message).toContain('config unreadable');
  });
});
