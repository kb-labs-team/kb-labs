import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
import qaCiEvidenceSyncCommand from '../../src/cli/commands/qa-ci-evidence-sync.js';
import type { QaCiEvidenceSyncFlags } from '../../src/cli/commands/flags.js';

let cwd: string;
const origRepo = process.env.GITHUB_REPOSITORY;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'qa-ci-sync-'));
  delete process.env.GITHUB_REPOSITORY;
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
  if (origRepo === undefined) delete process.env.GITHUB_REPOSITORY;
  else process.env.GITHUB_REPOSITORY = origRepo;
});

function makeContext(exec: ReturnType<typeof vi.fn>) {
  const { ui, captured } = createCapturedUI();
  const ctx = { host: 'cli', cwd, ui, api: { shell: { exec } } } as unknown as PluginCommandContextV3;
  return { ctx, captured };
}

describe('qa:ci-evidence-sync', () => {
  // audit: qa-ci-sync-missing-repo
  it('fails when repository is not provided via flag, config, or env', async () => {
    const exec = vi.fn();
    const { ctx } = makeContext(exec);

    const res = await qaCiEvidenceSyncCommand.execute(
      ctx,
      mockCLIInput<QaCiEvidenceSyncFlags>({ flags: { workflow: 'ci.yml', limit: 5, output: '.kb/qa/ci/evidence', json: true } }),
    );

    expect(res).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_COMMAND_FAILED' } });
    expect(exec).not.toHaveBeenCalled();
  });

  // audit: qa-ci-sync-cached-downloaded-unavailable
  it('classifies cached, downloaded, and unavailable run dossiers', async () => {
    const outDir = '.kb/qa/ci/evidence';
    mkdirSync(join(cwd, outDir, '101'), { recursive: true });
    writeFileSync(join(cwd, outDir, '101', 'dossier.json'), '{}');

    const exec = vi.fn().mockImplementation(async (_bin: string, args: string[]) => {
      if (args[0] === 'run' && args[1] === 'list') {
        return {
          ok: true,
          code: 0,
          stderr: '',
          stdout: JSON.stringify([{ databaseId: 101 }, { databaseId: 102 }, { databaseId: 103 }]),
        };
      }
      if (args[0] === 'run' && args[1] === 'download' && args[2] === '102') {
        const dirIdx = args.indexOf('--dir');
        const dir = args[dirIdx + 1]!;
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'dossier.json'), '{}');
        return { ok: true, code: 0, stderr: '', stdout: '' };
      }
      return { ok: false, code: 1, stderr: 'artifact expired', stdout: '' };
    });

    const { ctx } = makeContext(exec);
    const res = await qaCiEvidenceSyncCommand.execute(
      ctx,
      mockCLIInput<QaCiEvidenceSyncFlags>({
        flags: { repository: 'acme/repo', workflow: 'ci.yml', limit: 3, output: outDir, json: true },
      }),
    );

    expect(res).toEqual({
      requestedRuns: 3,
      cachedRunIds: ['101'],
      downloadedRunIds: ['102'],
      unavailableRunIds: ['103'],
    });
  });
});
