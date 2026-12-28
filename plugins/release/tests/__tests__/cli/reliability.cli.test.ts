import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import type { IDocumentDatabase } from '@kb-labs/sdk';
import { createInMemoryReleaseDb } from '../helpers/in-memory-db.js';

let activeRepoRoot = '';
let activeDb: IDocumentDatabase | undefined;
let activeConfig: Record<string, unknown> | undefined;

vi.mock('../../../src/shared/utils.js', () => ({
  findRepoRoot: vi.fn(async () => activeRepoRoot),
}));

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    useDocumentDatabase: vi.fn(() => activeDb),
    useConfig: vi.fn(async () => activeConfig),
  };
});

import reliabilityCommand from '../../../src/cli/commands/reliability.js';
import { upsertReleaseExecutions } from '../../../src/core/reliability-db.js';

const tempDirs: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  activeDb = undefined;
  activeConfig = undefined;
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeRoot(): string {
  const root = join(tmpdir(), `kb-rel-cli-rel-${randomBytes(4).toString('hex')}`);
  tempDirs.push(root);
  mkdirSync(root, { recursive: true });
  activeRepoRoot = root;
  return root;
}

describe('release:reliability CLI command (S-465.2, S-465.3)', () => {
  // case: S-465.2
  it('reports degraded unavailable storage honestly in human and JSON modes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T12:00:00.000Z'));
    const root = makeRoot();
    activeDb = undefined;
    activeConfig = { repository: 'acme/demo' };

    const { ui } = createCapturedUI();
    const sideBoxSpy = vi.spyOn(ui, 'sideBox');
    const ctx = createMockContext({ ui, cwd: root });

    const human = await reliabilityCommand.execute(
      ctx as never,
      mockCLIInput({ flags: { window: '30d' } }),
    );
    const json = await reliabilityCommand.execute(
      ctx as never,
      mockCLIInput({ flags: { window: '30d', json: true } }),
    );

    if (!('storageStatus' in human)) {
      throw new Error('Command failed');
    }
    expect(human.storageStatus).toBe('unavailable');
    expect(human.healthState).toBe('degraded');
    expect(human.metrics).toBeNull();
    expect(json).toEqual(human);
    expect(sideBoxSpy).toHaveBeenCalledTimes(1);
  });

  // case: S-465.3
  it('computes summary metrics and failure taxonomy from documentDatabase', async () => {
    const root = makeRoot();
    const db = createInMemoryReleaseDb();
    activeDb = db;
    activeConfig = { repository: 'acme/demo' };

    const nowIso = new Date().toISOString();
    await upsertReleaseExecutions({ repoRoot: root, db }, [
      {
        executionId: 'exec_ok',
        projectScope: 'root',
        provider: 'github-actions',
        repo: 'acme/demo',
        externalRunId: '201',
        operation: 'publish',
        track: 'npm',
        channel: 'stable',
        startedAt: nowIso,
        completedAt: nowIso,
        durationMs: 90_000,
        attemptCount: 1,
        firstAttemptOutcome: 'success',
        finalOutcome: 'success',
        recoveredOnRetry: false,
        isRollback: false,
        syncedAt: nowIso,
      },
      {
        executionId: 'exec_fail',
        projectScope: 'root',
        provider: 'github-actions',
        repo: 'acme/demo',
        externalRunId: '202',
        operation: 'publish',
        track: 'npm',
        channel: 'stable',
        startedAt: nowIso,
        completedAt: nowIso,
        durationMs: 45_000,
        attemptCount: 1,
        firstAttemptOutcome: 'failure',
        finalOutcome: 'failure',
        recoveredOnRetry: false,
        isRollback: false,
        failureClass: 'environment',
        failureSummary: 'Registry auth error',
        syncedAt: nowIso,
      },
    ]);

    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: root });

    const res = await reliabilityCommand.execute(
      ctx as never,
      mockCLIInput({ flags: { window: '30d', channel: 'stable', json: true } }),
    );

    if (!('storageStatus' in res)) {
      throw new Error('Command failed');
    }
    expect(res.storageStatus).toBe('available');
    expect(res.healthState).toBe('insufficient-data');
    expect(res.sampleSize).toBe(2);
    expect(res.metrics?.firstPassSuccessRate).toEqual({
      value: 0.5,
      numerator: 1,
      denominator: 2,
    });
    expect(res.failureTaxonomy[0]).toMatchObject({
      failureClass: 'environment',
      count: 1,
    });
  });
});
