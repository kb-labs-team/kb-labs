import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { QaE2eFlakyUpdateFlags } from '../../src/cli/commands/flags.js';
import qaE2eFlakyUpdateCommand from '../../src/cli/commands/qa-e2e-flaky-update.js';

let cwd: string;
let shardsDir: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'qa-flaky-update-cli-'));
  shardsDir = mkdtempSync(join(tmpdir(), 'qa-flaky-shards-'));
  mkdirSync(join(shardsDir, 'flaky-report-1'), { recursive: true });
  writeFileSync(
    join(shardsDir, 'flaky-report-1', 'flaky-report.json'),
    JSON.stringify([
      {
        suite: 'studio',
        spec: 'qa.spec.ts',
        testId: 'T1',
        title: 'renders overview',
        outcome: 'flaky',
        attempts: [
          { status: 'failed', retry: 0, durationMs: 1200, errorCategory: 'ws-flake' },
          { status: 'passed', retry: 1, durationMs: 300 },
        ],
      },
    ]),
  );
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
  rmSync(shardsDir, { recursive: true, force: true });
});

describe('qa:e2e:flaky:update', () => {
  it('refuses missing mode flags, honors --dry-run without disk writes, and ingests shard directories', async () => {
    const { ui } = createCapturedUI();

    const noFlags = await qaE2eFlakyUpdateCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<QaE2eFlakyUpdateFlags>({
        flags: { sync: false, 'dry-run': false, agent: false, json: true },
      }),
    );
    expect(noFlags).toMatchObject({ ok: false });

    const dryRun = await qaE2eFlakyUpdateCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<QaE2eFlakyUpdateFlags>({
        flags: { ingest: shardsDir, sync: false, 'dry-run': true, agent: false, json: true },
      }),
    );
    expect(dryRun).toMatchObject({ dryRun: true });
    expect(existsSync(join(cwd, '.kb/qa/snapshots/e2e-flaky.json'))).toBe(false);

    const ingested = await qaE2eFlakyUpdateCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<QaE2eFlakyUpdateFlags>({
        flags: { ingest: shardsDir, sync: false, 'dry-run': false, agent: false, json: true },
      }),
    );
    expect(ingested).toBeDefined();
    expect(existsSync(join(cwd, '.kb/qa/snapshots/e2e-flaky.json'))).toBe(true);
  });
});
