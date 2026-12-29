import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { InMemoryDocumentDatabase } from '@kb-labs/sdk/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { QA_COLLECTIONS } from '../../src/contracts/index.js';
import attentionHandler from '../../src/rest/handlers/attention-handler.js';
import proposalCreateHandler from '../../src/rest/handlers/proposal-create-handler.js';
import { buildRestTestContext, createRestTestRepo } from './rest-test-helper.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {rmSync(dir, { recursive: true, force: true });}
});

describe('attention-handler', () => {
  it('computes derived count across pending, pending_and_failures, and off modes', async () => {
    const cwd = createRestTestRepo(tempDirs);
    const db = new InMemoryDocumentDatabase();

    await proposalCreateHandler.execute(buildRestTestContext({ cwd, db }), {
      body: { caseId: 'S-187', reason: 'Pending check' },
    });
    await db.insertOne(QA_COLLECTIONS.RUNS, {
      projectId: 'prj_rest_test',
      runId: 'run-fail-1',
      runner: 'kb-journey',
      profileId: 'local-linux',
      mode: 'local',
      commitSha: '1111111',
      branch: 'main',
      verifiedCount: 0,
      failedCount: 1,
      skippedCount: 0,
      durationMs: 200,
      finishedAt: '2026-12-29T18:00:00.000Z',
      status: 'failed',
      failures: [],
    });

    const pendingRes = await attentionHandler.execute(buildRestTestContext({ cwd, db }), {});
    expect(pendingRes).toMatchObject({ count: 1, pendingProposals: 1, mode: 'pending' });

    mkdirSync(join(cwd, '.kb'), { recursive: true });
    writeFileSync(
      join(cwd, '.kb/kb.config.jsonc'),
      JSON.stringify({ plugins: { qa: { attentionMode: 'pending_and_failures' } } }),
    );
    const combined = await attentionHandler.execute(buildRestTestContext({ cwd, db }), {});
    expect(combined).toMatchObject({ count: 2, pendingProposals: 1, failedRuns: 1 });

    writeFileSync(
      join(cwd, '.kb/kb.config.jsonc'),
      JSON.stringify({ plugins: { qa: { attentionMode: 'off' } } }),
    );
    const offRes = await attentionHandler.execute(buildRestTestContext({ cwd, db }), {});
    expect(offRes).toMatchObject({ count: 0, pendingProposals: 1, mode: 'off' });
  });
});
