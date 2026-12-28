import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
import qaCiEvidenceCaptureCommand from '../../src/cli/commands/qa-ci-evidence-capture.js';
import type { QaCiEvidenceCaptureFlags } from '../../src/cli/commands/flags.js';

let cwd: string;
const origRepo = process.env.GITHUB_REPOSITORY;
const origRunId = process.env.GITHUB_RUN_ID;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'qa-ci-capture-'));
  delete process.env.GITHUB_REPOSITORY;
  delete process.env.GITHUB_RUN_ID;
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
  if (origRepo === undefined) delete process.env.GITHUB_REPOSITORY;
  else process.env.GITHUB_REPOSITORY = origRepo;
  if (origRunId === undefined) delete process.env.GITHUB_RUN_ID;
  else process.env.GITHUB_RUN_ID = origRunId;
});

function makeContext(exec: ReturnType<typeof vi.fn>) {
  const { ui, captured } = createCapturedUI();
  const ctx = { host: 'cli', cwd, ui, api: { shell: { exec } } } as unknown as PluginCommandContextV3;
  return { ctx, captured };
}

describe('qa:ci-evidence-capture', () => {
  // audit: qa-ci-capture-missing-inputs
  it('fails when repository or run-id is missing', async () => {
    const exec = vi.fn();
    const { ctx } = makeContext(exec);

    const res = await qaCiEvidenceCaptureCommand.execute(
      ctx,
      mockCLIInput<QaCiEvidenceCaptureFlags>({ flags: { output: 'dossier.json', json: true } }),
    );

    expect(res).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_COMMAND_FAILED' } });
    expect(exec).not.toHaveBeenCalled();
  });

  // audit: qa-ci-capture-writes-dossier
  it('captures dossier via gh CLI, excludes requested jobs, and writes output JSON', async () => {
    const exec = vi.fn().mockImplementation(async (_bin: string, args: string[]) => {
      const joined = args.join(' ');
      if (joined.includes('/actions/runs/42/jobs')) {
        return {
          ok: true,
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            jobs: [
              { id: 1, name: 'build', conclusion: 'success', started_at: null, completed_at: null, html_url: 'https://example.test/job/1', steps: [] },
              { id: 2, name: 'collector', conclusion: 'success', started_at: null, completed_at: null, html_url: 'https://example.test/job/2', steps: [] },
            ],
          }),
        };
      }
      if (joined.includes('/actions/runs/42')) {
        return {
          ok: true,
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            id: 42,
            run_attempt: 1,
            event: 'push',
            status: 'completed',
            conclusion: 'success',
            run_started_at: null,
            updated_at: null,
            head_sha: 'deadbeef',
            head_branch: 'main',
            html_url: 'https://example.test/run/42',
            name: 'CI',
          }),
        };
      }
      return { ok: true, code: 0, stderr: '', stdout: '' };
    });

    const { ctx } = makeContext(exec);
    const outPath = '.kb/qa/ci/dossier.json';
    const res = await qaCiEvidenceCaptureCommand.execute(
      ctx,
      mockCLIInput<QaCiEvidenceCaptureFlags>({
        flags: { repository: 'acme/repo', 'run-id': '42', output: outPath, 'exclude-job': 'collector', json: true },
      }),
    );

    const savedPath = join(cwd, outPath);
    expect(existsSync(savedPath)).toBe(true);
    const saved = JSON.parse(readFileSync(savedPath, 'utf8')) as { jobs: Array<{ name: string }>; collectionStatus: string };
    expect(saved.collectionStatus).toBe('complete');
    expect(saved.jobs.map((j) => j.name)).toEqual(['build']);
    expect(res).toMatchObject({ run: { id: '42' }, collectionStatus: 'complete' });
  });
});
