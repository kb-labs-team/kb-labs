import { rmSync } from 'node:fs';
import { InMemoryDocumentDatabase } from '@kb-labs/sdk/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { QA_ERROR_CODES } from '../../src/contracts/index.js';
import proposalCreateHandler from '../../src/rest/handlers/proposal-create-handler.js';
import proposalDetailHandler from '../../src/rest/handlers/proposal-detail-handler.js';
import { buildRestTestContext, createRestTestRepo } from './rest-test-helper.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {rmSync(dir, { recursive: true, force: true });}
});

describe('proposal-detail-handler', () => {
  it('fetches an existing proposal by ID and returns 404 QA_PROPOSAL_NOT_FOUND for unknown IDs', async () => {
    const cwd = createRestTestRepo(tempDirs);
    const db = new InMemoryDocumentDatabase();

    const created = await proposalCreateHandler.execute(buildRestTestContext({ cwd, db }), {
      body: { caseId: 'S-187', reason: 'Detail lookup' },
    });

    const detail = await proposalDetailHandler.execute(buildRestTestContext({ cwd, db }), {
      params: { proposalId: created.id },
    });
    expect(detail.schema).toBe('kb.qa-proposal-detail/v1');
    expect(detail.proposal.id).toBe(created.id);

    await expect(
      proposalDetailHandler.execute(buildRestTestContext({ cwd, db }), {
        params: { proposalId: 'prop_missing' },
      }),
    ).rejects.toMatchObject({ statusCode: 404, code: QA_ERROR_CODES.PROPOSAL_NOT_FOUND });
  });
});
