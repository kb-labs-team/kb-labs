import { rmSync } from 'node:fs';
import { InMemoryDocumentDatabase } from '@kb-labs/sdk/testing';
import { afterEach, describe, expect, it } from 'vitest';
import proposalCreateHandler from '../../src/rest/handlers/proposal-create-handler.js';
import proposalsHandler from '../../src/rest/handlers/proposals-handler.js';
import { buildRestTestContext, createRestTestRepo } from './rest-test-helper.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {rmSync(dir, { recursive: true, force: true });}
});

describe('proposals-handler', () => {
  it('lists proposals filtered by status and caseId with accurate pendingCount', async () => {
    const cwd = createRestTestRepo(tempDirs);
    const db = new InMemoryDocumentDatabase();

    await proposalCreateHandler.execute(buildRestTestContext({ cwd, db }), {
      body: { caseId: 'S-187', reason: 'First' },
    });
    await proposalCreateHandler.execute(buildRestTestContext({ cwd, db }), {
      body: { surfaceId: 'cli:kb demo unmapped', reason: 'Second' },
    });

    const filtered = await proposalsHandler.execute(buildRestTestContext({ cwd, db }), {
      query: { status: 'pending', caseId: 'S-187', limit: '10' },
    });
    expect(filtered.schema).toBe('kb.qa-proposals/v1');
    expect(filtered.pendingCount).toBe(2);
    expect(filtered.items).toHaveLength(1);
    expect(filtered.items[0]?.caseId).toBe('S-187');
  });
});
