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
        githubActions: [
          {
            id: 'main-repo',
            repo: 'kb-labs-team/kb-labs',
            tokenEnv: 'FINOPS_MISSING_TEST_TOKEN',
          },
        ],
      };
    },
    useDocumentDatabase: () => mockDb,
  };
});

import syncCmd from '../../src/cli/commands/sync.js';

describe('finops.sync CLI command', () => {
  beforeEach(() => {
    mockDb = createInMemoryFinopsDb();
    mockConfigError = undefined;
  });

  it('collects configured repos and reports missing_token status without crashing', async () => {
    const ctx = createTestContext({ pluginId: '@kb-labs/finops', host: 'cli' });
    const res = await syncCmd.execute(ctx, { flags: {}, argv: [] } as never) as {
      exitCode: number;
      result: { reposCollected: number; repos: Array<{ repoId: string; repo: string; status: string }> };
    };

    expect(res.exitCode).toBe(0);
    expect(res.result.reposCollected).toBe(1);
    expect(res.result.repos[0]).toMatchObject({ repoId: 'main-repo', repo: 'kb-labs-team/kb-labs', status: 'missing_token' });
  });

  it('returns FINOPS_INTERNAL_ERROR envelope when sync throws', async () => {
    mockConfigError = new Error('sync config failed');
    const ctx = createTestContext({ pluginId: '@kb-labs/finops', host: 'cli' });
    const res = await syncCmd.execute(ctx, { flags: {}, argv: [] } as never) as {
      exitCode: number;
      result: { ok: boolean; error: { code: string; message: string } };
    };

    expect(res.exitCode).toBe(1);
    expect(res.result.ok).toBe(false);
    expect(res.result.error.code).toBe('FINOPS_INTERNAL_ERROR');
    expect(res.result.error.message).toContain('sync config failed');
  });
});
