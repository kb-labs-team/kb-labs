import { rmSync } from 'node:fs';
import { InMemoryDocumentDatabase } from '@kb-labs/sdk/testing';
import { afterEach, describe, expect, it } from 'vitest';
import overviewHandler from '../../src/rest/handlers/overview-handler.js';
import proposalCreateHandler from '../../src/rest/handlers/proposal-create-handler.js';
import { buildRestTestContext, createRestTestRepo } from './rest-test-helper.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {rmSync(dir, { recursive: true, force: true });}
});

describe('overview-handler', () => {
  it('aggregates module coverage counts and pending review previews', async () => {
    const cwd = createRestTestRepo(tempDirs);
    const db = new InMemoryDocumentDatabase();

    await proposalCreateHandler.execute(buildRestTestContext({ cwd, db }), {
      body: { caseId: 'S-187', reason: 'Preview pending review' },
    });

    const overview = await overviewHandler.execute(buildRestTestContext({ cwd, db }), {});
    expect(overview.schema).toBe('kb.qa-overview/v2');
    expect(overview.counts.totalCases).toBe(1);
    expect(overview.counts.pendingProposals).toBe(1);
    expect(overview.pendingReviews).toHaveLength(1);
  });
});
