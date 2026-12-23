import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestContext } from '@kb-labs/sdk';
import { createInMemoryFinopsDb } from './helpers/in-memory-db.js';

let mockDb = createInMemoryFinopsDb();

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    useConfig: async () => ({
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
    }),
    useDocumentDatabase: () => mockDb,
  };
});

import statusCmd from '../src/cli/commands/status.js';
import dueCmd from '../src/cli/commands/due.js';
import ciCmd from '../src/cli/commands/ci.js';

describe('finops CLI command contracts', () => {
  beforeEach(() => {
    mockDb = createInMemoryFinopsDb();
  });

  // case: S-405.5
  it('executes status, due, and ci commands with exitCode 0', async () => {
    const ctx = createTestContext({ pluginId: '@kb-labs/finops', host: 'cli' });
    const statusRes = await statusCmd.execute(ctx, { flags: {}, argv: [] } as never) as { exitCode: number };
    expect(statusRes.exitCode).toBe(0);

    const dueRes = await dueCmd.execute(ctx, { flags: {}, argv: [] } as never) as { exitCode: number };
    expect(dueRes.exitCode).toBe(0);

    const ciRes = await ciCmd.execute(ctx, { flags: {}, argv: [] } as never) as { exitCode: number };
    expect(ciRes.exitCode).toBe(0);
  });
});
