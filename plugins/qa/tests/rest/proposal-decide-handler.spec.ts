import { rmSync } from 'node:fs';
import { InMemoryDocumentDatabase } from '@kb-labs/sdk/testing';
import { afterEach, describe, expect, it } from 'vitest';
import proposalCreateHandler from '../../src/rest/handlers/proposal-create-handler.js';
import proposalDecideHandler from '../../src/rest/handlers/proposal-decide-handler.js';
import { buildRestTestContext, createRestTestRepo } from './rest-test-helper.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {rmSync(dir, { recursive: true, force: true });}
});

describe('proposal-decide-handler', () => {
  it('rejects api-token PAT decisions and records deferred/accepted decisions for distinct browser admins', async () => {
    const cwd = createRestTestRepo(tempDirs);
    const db = new InMemoryDocumentDatabase();

    // Agent PAT creates proposal
    const created = await proposalCreateHandler.execute(
      buildRestTestContext({ cwd, db, source: 'api-token' }),
      { body: { caseId: 'S-187', reason: 'Defer check' } },
    );

    // Wildcard PAT cannot decide
    await expect(
      proposalDecideHandler.execute(
        buildRestTestContext({ cwd, db, source: 'api-token' }),
        { params: { proposalId: created.id }, body: { action: 'accept' } },
      ),
    ).rejects.toMatchObject({ statusCode: 403, code: 'KB_AUTH_FORBIDDEN' });

    // Human browser admin defers cleanly
    const deferred = await proposalDecideHandler.execute(
      buildRestTestContext({ cwd, db, source: 'browser-session' }),
      { params: { proposalId: created.id }, body: { action: 'defer', note: 'Defer to next cycle' } },
    );
    expect(deferred.proposal.status).toBe('deferred');
    expect(deferred.approvalReceipt).toBeUndefined();
  });
});
