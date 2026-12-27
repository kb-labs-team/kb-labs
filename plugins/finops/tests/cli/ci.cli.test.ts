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
        items: [],
        githubActions: [{ id: 'core', repo: 'kb-labs-team/kb-labs', tokenEnv: 'MISSING_GH_TOKEN' }],
      };
    },
    useDocumentDatabase: () => mockDb,
  };
});

import ciCmd from '../../src/cli/commands/ci.js';

describe('finops.ci CLI command', () => {
  beforeEach(() => {
    mockDb = createInMemoryFinopsDb();
    mockConfigError = undefined;
  });

  it('returns structured CI report payload with exitCode 0', async () => {
    const ctx = createTestContext({ pluginId: '@kb-labs/finops', host: 'cli' });
    const res = await ciCmd.execute(ctx, { flags: {}, argv: [] } as never) as {
      exitCode: number;
      result: { totalBillableMinutes: number; totalWastedBillableMinutes: number; wastedSharePct: number; repos: unknown[] };
    };

    expect(res.exitCode).toBe(0);
    expect(res.result.totalBillableMinutes).toBe(0);
    expect(res.result.totalWastedBillableMinutes).toBe(0);
    expect(res.result.wastedSharePct).toBe(0);
    expect(Array.isArray(res.result.repos)).toBe(true);
  });

  it('returns FINOPS_INTERNAL_ERROR when report collection throws', async () => {
    mockConfigError = new Error('db unavailable');
    const ctx = createTestContext({ pluginId: '@kb-labs/finops', host: 'cli' });
    const res = await ciCmd.execute(ctx, { flags: {}, argv: [] } as never) as {
      exitCode: number;
      result: { ok: boolean; error: { code: string; message: string } };
    };

    expect(res.exitCode).toBe(1);
    expect(res.result.ok).toBe(false);
    expect(res.result.error.code).toBe('FINOPS_INTERNAL_ERROR');
    expect(res.result.error.message).toContain('db unavailable');
  });
});
