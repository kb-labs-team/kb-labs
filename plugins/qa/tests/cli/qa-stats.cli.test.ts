import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    useConfig: vi.fn().mockResolvedValue(null),
  };
});

import type { PluginCommandContextV3 } from '@kb-labs/sdk';
import { createCapturedUI, mockCLIInput } from '@kb-labs/sdk/testing';
import { SnapshotStore } from '../../src/core/index.js';
import qaStatsCommand from '../../src/cli/commands/qa-stats.js';
import type { QaStatsFlags } from '../../src/cli/commands/flags.js';

let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'qa-stats-cli-'));
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

function makeContext(envelope: unknown, code = 0) {
  const { ui, captured } = createCapturedUI();
  const exec = vi.fn().mockImplementation(async (bin: string, args: string[]) => {
    if (bin === 'git') {
      const value = args.includes('--short') ? 'abc123' : args.includes('--abbrev-ref') ? 'main' : 'msg';
      return { ok: true, code: 0, stdout: value, stderr: '' };
    }
    return { ok: code === 0, code, stdout: JSON.stringify(envelope), stderr: '' };
  });
  const ctx = { host: 'cli', cwd, ui, api: { shell: { exec } } } as unknown as PluginCommandContextV3;
  return { ctx, captured };
}

const STATS_PAYLOAD = {
  score: 91,
  grade: 'A',
  summary: { total: 5, healthy: 5, warning: 0, error: 0, total_errors: 0, total_warnings: 0 },
  by_category: {},
  issues_by_type: {},
  coverage: {},
};

describe('qa:stats', () => {
  // audit: qa-stats-json-save
  it('saves stats snapshot and returns JSON report when --json is set', async () => {
    const { ctx } = makeContext({ ok: true, data: STATS_PAYLOAD });

    const res = await qaStatsCommand.execute(ctx, mockCLIInput<QaStatsFlags>({ flags: { save: true, json: true } }));

    expect(res).toBeDefined();
    expect(res).not.toHaveProperty('ok', false);
    expect(new SnapshotStore(cwd).latestStats()?.raw.score).toBe(91);
  });

  // audit: qa-stats-text-no-save
  it('renders stats report to UI and skips persistence when --no-save', async () => {
    const { ctx, captured } = makeContext({ ok: true, data: STATS_PAYLOAD });

    const res = await qaStatsCommand.execute(ctx, mockCLIInput<QaStatsFlags>({ flags: { save: false, json: false } }));

    expect(res).toEqual({});
    expect(captured.success.length).toBeGreaterThan(0);
    expect(new SnapshotStore(cwd).latestStats()).toBeNull();
  });
});
