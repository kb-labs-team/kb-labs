import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IDocumentDatabase, PluginContextV3 } from '@kb-labs/sdk';
import { createInMemoryFinopsDb } from './helpers/in-memory-db.js';

let mockConfig: unknown = {};
let mockDb: IDocumentDatabase;

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    useConfig: async () => mockConfig,
    useDocumentDatabase: () => mockDb,
  };
});

import statusCmd from '../src/cli/commands/status.js';
import dueCmd from '../src/cli/commands/due.js';
import paidCmd from '../src/cli/commands/paid.js';
import anomaliesCmd from '../src/cli/commands/anomalies.js';
import overviewHandler from '../src/rest/handlers/overview-handler.js';
import attentionHandler from '../src/rest/handlers/attention-handler.js';
import markPaidHandler from '../src/rest/handlers/mark-paid-handler.js';
import { syncNow } from '../src/core/service.js';

const fakeCtx = {
  host: 'cli',
  platform: { logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } },
} as unknown as PluginContextV3;

describe('finops CLI, REST, and service integration', () => {
  beforeEach(() => {
    mockDb = createInMemoryFinopsDb();
    mockConfig = {
      baseCurrency: 'USD',
      budget: { monthlyLimit: 100, warnPct: 85 },
      items: [
        {
          id: 'vps-prod',
          name: 'Prod VPS',
          category: 'infra',
          amount: 25,
          currency: 'USD',
          cycle: 'monthly',
          nextDueDate: '2026-01-01',
          remindDays: [7],
        },
      ],
      githubActions: [
        {
          id: 'main-repo',
          repo: 'kb-labs-team/kb-labs',
          tokenEnv: 'MISSING_FINOPS_TOKEN',
        },
      ],
    };
  });

  // case: S-405.1
  // case: S-405.2
  // case: S-405.3
  // case: S-405.4
  it('supports status, due, paid, sync, anomalies, overview, and attention end-to-end', async () => {
    const syncRes = await syncNow(fakeCtx, { env: {} });
    expect(syncRes.reposCollected).toBe(1);
    expect(syncRes.repos[0]?.status).toBe('missing_token');

    const statusOut = await statusCmd.execute(fakeCtx, { flags: {}, argv: [] } as never) as { exitCode: number; result: { monthlyBurn: number; overdueCount: number } };
    expect(statusOut.exitCode).toBe(0);
    expect(statusOut.result.monthlyBurn).toBe(25);
    expect(statusOut.result.overdueCount).toBe(1);

    const attentionBefore = await attentionHandler.execute(fakeCtx, undefined);
    expect(attentionBefore.severity).toBe('critical');
    expect(attentionBefore.label).toBe('1');

    const dueOut = await dueCmd.execute(fakeCtx, { flags: { days: 30 }, argv: [] } as never) as { exitCode: number; result: { items: Array<{ id: string }> } };
    expect(dueOut.exitCode).toBe(0);
    expect(dueOut.result.items).toHaveLength(1);

    const paidOut = await paidCmd.execute(fakeCtx, { flags: { id: 'vps-prod', note: 'inv-42' }, argv: [] } as never) as { exitCode: number; result: { record: { nextDueDate: string } } };
    expect(paidOut.exitCode).toBe(0);
    expect(paidOut.result.record.nextDueDate).toBe('2026-02-01');

    const paidRest = await markPaidHandler.execute(fakeCtx, { body: { itemId: 'vps-prod', amount: 25 } });
    expect(paidRest.record.nextDueDate).toBe('2026-03-01');

    const overview = await overviewHandler.execute(fakeCtx, undefined);
    expect(overview.renewals.recentPayments).toHaveLength(2);

    const anomaliesOut = await anomaliesCmd.execute(fakeCtx, { flags: {}, argv: [] } as never) as { exitCode: number; result: { anomalies: Array<{ kind: string }> } };
    expect(anomaliesOut.exitCode).toBe(0);
    expect(anomaliesOut.result.anomalies.some((a) => a.kind === 'source_error')).toBe(true);
  });

  // case: S-405.2
  it('returns typed FINOPS_ITEM_NOT_FOUND error when marking unknown item paid', async () => {
    const res = await paidCmd.execute(fakeCtx, { flags: { id: 'nope' }, argv: [] } as never) as { exitCode: number; result: { error: { code: string } } };
    expect(res.exitCode).toBe(1);
    expect(res.result.error.code).toBe('FINOPS_ITEM_NOT_FOUND');
  });
});
