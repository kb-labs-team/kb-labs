import { rmSync } from 'node:fs';
import { InMemoryDocumentDatabase } from '@kb-labs/sdk/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { QA_COLLECTIONS } from '../../src/contracts/index.js';
import runsHandler from '../../src/rest/handlers/runs-handler.js';
import { buildRestTestContext, createRestTestRepo } from './rest-test-helper.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {rmSync(dir, { recursive: true, force: true });}
});

describe('runs-handler', () => {
  it('returns kb.qa-runs/v2 across empty and insufficientHistory states', async () => {
    const cwd = createRestTestRepo(tempDirs);
    const db = new InMemoryDocumentDatabase();

    const empty = await runsHandler.execute(buildRestTestContext({ cwd, db }), {});
    expect(empty.schema).toBe('kb.qa-runs/v2');
    expect(empty.comparisonState).toBe('empty');

    await db.insertOne(QA_COLLECTIONS.RUNS, {
      projectId: 'prj_rest_test',
      runId: 'jrn-20261229-local-01',
      runner: 'kb-journey',
      profileId: 'local-macos',
      mode: 'local',
      commitSha: '125e049f41ab',
      branch: 'master',
      verifiedCount: 1,
      failedCount: 0,
      skippedCount: 0,
      durationMs: 900,
      finishedAt: '2026-12-29T19:00:00.000Z',
      status: 'passed',
      failures: [],
    });

    const single = await runsHandler.execute(buildRestTestContext({ cwd, db }), {});
    expect(single.comparisonState).toBe('insufficientHistory');
    expect(single.recent[0]?.runId).toBe('jrn-20261229-local-01');
  });
});
