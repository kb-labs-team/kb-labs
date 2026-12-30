import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryDocumentDatabase } from '@kb-labs/sdk/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { aggregateQARuns } from '../../src/core/index.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('aggregateQARuns FAIL dominance & candidate tracking', () => {
  // case: S-477.2
  it('ensures FAIL dominates PASS on the same profile and tracks missingCandidateRunFiles on v3 records', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'qa-runs-agg-'));
    tempDirs.push(cwd);
    mkdirSync(join(cwd, '.kb/qa/runs'), { recursive: true });

    writeFileSync(
      join(cwd, '.kb/qa/runs/pass.json'),
      JSON.stringify({
        schema: 'kb.qa-case-run/v3',
        runId: 'run-pass',
        mode: 'local',
        candidateId: 'sha256:cand1',
        profile: { os: 'linux-x64' },
        claims: [{ claimId: 'S-100.1', kind: 'e2e', status: 'PASS' }],
      }),
    );
    writeFileSync(
      join(cwd, '.kb/qa/runs/fail.json'),
      JSON.stringify({
        schema: 'kb.qa-case-run/v3',
        runId: 'run-fail',
        mode: 'local',
        candidateId: 'sha256:cand1',
        profile: { os: 'linux-x64' },
        claims: [{ claimId: 'S-100.1', kind: 'e2e', status: 'FAIL' }],
      }),
    );
    writeFileSync(
      join(cwd, '.kb/qa/runs/no-cand.json'),
      JSON.stringify({
        schema: 'kb.qa-case-run/v3',
        runId: 'run-no-cand',
        mode: 'secured',
        profile: { os: 'linux-x64' },
        claims: [{ claimId: 'S-100.1', kind: 'e2e', status: 'PASS' }],
      }),
    );

    const result = await aggregateQARuns({
      cwd,
      projectId: 'prj_1',
      db: new InMemoryDocumentDatabase(),
    });

    expect(result.stepStatusesByProfile.get('local-linux')?.get('S-100.1')).toBe('FAIL');
    expect(result.stepStatusesByProfile.get('secured-linux')?.get('S-100.1')).toBeUndefined();
    expect(result.observedCandidateIds).toEqual(['sha256:cand1']);
    expect(result.missingCandidateRunFiles).toContain('.kb/qa/runs/no-cand.json');
  });
});
