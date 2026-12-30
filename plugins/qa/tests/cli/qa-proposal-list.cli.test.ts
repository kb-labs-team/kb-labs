import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  InMemoryDocumentDatabase,
  createCapturedUI,
  createMockContext,
  mockCLIInput,
} from '@kb-labs/sdk/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { QaProposalListFlags } from '../../src/cli/commands/flags.js';
import qaProposalListCommand from '../../src/cli/commands/qa-proposal-list.js';
import { createQAProposal } from '../../src/core/index.js';

let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'qa-prop-list-cli-'));
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

describe('qa:proposal:list', () => {
  // case: S-477.3
  it('fails closed when documentDatabase is absent and filters proposals by --status and --case', async () => {
    const { ui } = createCapturedUI();
    const noDbCtx = createMockContext({ ui, cwd });
    (noDbCtx.platform as unknown as Record<string, unknown>).documentDatabase = undefined;

    const missingDbRes = await qaProposalListCommand.execute(
      noDbCtx as never,
      mockCLIInput<QaProposalListFlags>({ flags: { limit: 50, json: true } }),
    );
    expect(missingDbRes).toMatchObject({
      ok: false,
      error: { code: 'KB_ADAPTER_NOT_CONFIGURED' },
    });

    const db = new InMemoryDocumentDatabase();
    const ctx = createMockContext({ ui, cwd });
    (ctx.platform as unknown as Record<string, unknown>).documentDatabase = db;
    (ctx as unknown as { caller: Record<string, unknown> }).caller = {
      authenticated: true,
      principalId: 'user:dev',
      principalType: 'local',
      requirePermission: () => undefined,
      hasPermission: () => true,
    };

    await createQAProposal({
      ctx: ctx as never,
      policyDigest: 'pol_1',
      input: { caseId: 'S-187', reason: 'First proposal' },
    });
    await createQAProposal({
      ctx: ctx as never,
      policyDigest: 'pol_1',
      input: { caseId: 'S-200', reason: 'Second proposal' },
    });

    const invalidStatus = await qaProposalListCommand.execute(
      ctx as never,
      mockCLIInput<QaProposalListFlags>({ flags: { status: 'bogus', limit: 50, json: true } }),
    );
    expect(invalidStatus).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_INPUT_INVALID' } });

    const filtered = await qaProposalListCommand.execute(
      ctx as never,
      mockCLIInput<QaProposalListFlags>({
        flags: { status: 'pending', case: 'S-187', limit: 50, json: true },
      }),
    );
    expect(filtered).toMatchObject({
      schema: 'kb.qa-proposals/v1',
      pendingCount: 2,
      items: [expect.objectContaining({ caseId: 'S-187' })],
    });
  });
});
