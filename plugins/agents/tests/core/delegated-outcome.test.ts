import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { evaluateDelegatedOutcome } from '../../src/core/core/delegated-outcome.js';
import type { SpawnAgentRequest } from '../../src/contracts/index.js';

const workingDir = '/tmp/kb-delegated-outcome-test';

function makeRequest(overrides: Partial<SpawnAgentRequest> = {}): SpawnAgentRequest {
  return {
    task: 'Implement helper',
    ...overrides,
  };
}

describe('evaluateDelegatedOutcome', () => {
  it('returns failure with child error when execution failed', () => {
    const outcome = evaluateDelegatedOutcome(
      makeRequest(),
      {
        success: false,
        reportOutcome: 'completed',
        filesCreated: [],
        filesModified: [],
        error: 'Timed out',
      },
      workingDir,
    );

    expect(outcome).toEqual({ success: false, error: 'Timed out' });
  });

  it('uses a fallback error message when execution failed without an error string', () => {
    const outcome = evaluateDelegatedOutcome(
      makeRequest(),
      {
        success: false,
        filesCreated: [],
        filesModified: [],
      },
      workingDir,
    );

    expect(outcome).toEqual({ success: false, error: 'Child execution failed' });
  });

  it('rejects missing explicit reportOutcome', () => {
    const outcome = evaluateDelegatedOutcome(
      makeRequest(),
      {
        success: true,
        filesCreated: [],
        filesModified: [],
      },
      workingDir,
    );

    expect(outcome).toEqual({
      success: false,
      error: 'Child did not provide an explicit outcome',
    });
  });

  it('rejects non-completed reportOutcome values', () => {
    const outcome = evaluateDelegatedOutcome(
      makeRequest(),
      {
        success: true,
        reportOutcome: 'blocked',
        filesCreated: [],
        filesModified: [],
      },
      workingDir,
    );

    expect(outcome).toEqual({
      success: false,
      error: 'Child reported blocked',
    });
  });

  it('succeeds when completed and no required artifacts are specified', () => {
    const outcome = evaluateDelegatedOutcome(
      makeRequest(),
      {
        success: true,
        reportOutcome: 'completed',
        filesCreated: [],
        filesModified: [],
      },
      workingDir,
    );

    expect(outcome).toEqual({ success: true });
  });

  it('resolves relative and absolute artifact paths against workingDir', () => {
    const absCreated = path.resolve(workingDir, 'src/new.ts');
    const outcome = evaluateDelegatedOutcome(
      makeRequest({
        requiredArtifacts: ['src/new.ts', path.resolve(workingDir, 'src/existing.ts')],
      }),
      {
        success: true,
        reportOutcome: 'completed',
        filesCreated: [absCreated],
        filesModified: ['./src/existing.ts'],
      },
      workingDir,
    );

    expect(outcome).toEqual({ success: true });
  });

  it('reports every missing required artifact', () => {
    const outcome = evaluateDelegatedOutcome(
      makeRequest({
        requiredArtifacts: ['src/a.ts', 'src/b.ts', 'src/c.ts'],
      }),
      {
        success: true,
        reportOutcome: 'completed',
        filesCreated: ['src/a.ts'],
        filesModified: [],
      },
      workingDir,
    );

    expect(outcome).toEqual({
      success: false,
      error: 'Required artifacts were not changed: src/b.ts, src/c.ts',
    });
  });
});
