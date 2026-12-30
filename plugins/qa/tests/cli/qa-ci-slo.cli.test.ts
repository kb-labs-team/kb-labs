import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PluginCommandContextV3, PluginContextV3 } from '@kb-labs/sdk';
import {
  InMemoryDocumentDatabase,
  createCapturedUI,
  createMockContext,
  mockCLIInput,
} from '@kb-labs/sdk/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CI_SLO_SCHEMA_VERSION, type CiSloSnapshot } from '../../src/contracts/index.js';
import type { QaCiEvidenceSyncFlags, QaCiOverviewFlags } from '../../src/cli/commands/flags.js';
import qaCiEvidenceSyncCommand from '../../src/cli/commands/qa-ci-evidence-sync.js';
import qaCiOverviewCommand from '../../src/cli/commands/qa-ci-overview.js';
import ciOverviewHandler from '../../src/rest/handlers/ci-overview-handler.js';

let cwd: string;
const origRepo = process.env.GITHUB_REPOSITORY;

const sampleSnapshot: CiSloSnapshot = {
  schemaVersion: CI_SLO_SCHEMA_VERSION,
  generatedAt: '2026-12-30T12:00:00.000Z',
  repo: 'kb-labs-team/kb-labs',
  windowDays: 7,
  overallStatus: 'WARN',
  metrics: [
    {
      id: 'mq_first_pass_rate_pct',
      group: 'ci',
      label: 'Merge Queue first-attempt pass rate',
      value: 93,
      unit: 'pct',
      status: 'WARN',
      target: 95,
      warn: 92,
      breach: 88,
    },
    {
      id: 'cache_usage_gb',
      group: 'resources',
      label: 'GitHub Actions cache usage (10 GB cap)',
      value: 4.8,
      unit: 'gb',
      status: 'GREEN',
      target: 5,
      warn: 6.5,
      breach: 8,
    },
  ],
  cacheUsage: { bytes: 5_153_960_755, gb: 4.8, count: 31 },
};

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'qa-ci-slo-cli-'));
  delete process.env.GITHUB_REPOSITORY;
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
  if (origRepo === undefined) {
    delete process.env.GITHUB_REPOSITORY;
  } else {
    process.env.GITHUB_REPOSITORY = origRepo;
  }
});

describe('qa CI SLO CLI & REST integration', () => {
  it('supports --dry-run and standalone --slo-snapshot ingest via qa ci evidence update', async () => {
    const db = new InMemoryDocumentDatabase();
    const { ui } = createCapturedUI();
    const base = createMockContext({ ui, cwd });
    const ctx = {
      ...base,
      host: 'cli',
      cwd,
      ui,
      tenantId: 't1',
      projectId: 'p1',
      platform: { ...base.platform, documentDatabase: db },
      api: { shell: { exec: async () => ({ ok: true, code: 0, stdout: '', stderr: '' }) } },
    } as unknown as PluginCommandContextV3;

    const snapPath = join(cwd, 'ci-slo-snapshot.json');
    writeFileSync(snapPath, JSON.stringify(sampleSnapshot));

    const dryRes = await qaCiEvidenceSyncCommand.execute(
      ctx,
      mockCLIInput<QaCiEvidenceSyncFlags>({
        flags: { workflow: 'ci.yml', limit: 5, output: '.kb/qa/ci/evidence', 'slo-snapshot': snapPath, 'dry-run': true, json: true },
      }),
    );
    expect(dryRes).toMatchObject({
      dryRun: true,
      sloSnapshot: { overallStatus: 'WARN', metricsCount: 2 },
    });

    const ingestRes = await qaCiEvidenceSyncCommand.execute(
      ctx,
      mockCLIInput<QaCiEvidenceSyncFlags>({
        flags: { workflow: 'ci.yml', limit: 5, output: '.kb/qa/ci/evidence', 'slo-snapshot': snapPath, json: true },
      }),
    );
    expect(ingestRes).toMatchObject({
      repo: 'kb-labs-team/kb-labs',
      overallStatus: 'WARN',
      metricsCount: 2,
      duplicate: false,
    });

    const cliOverview = await qaCiOverviewCommand.execute(
      ctx,
      mockCLIInput<QaCiOverviewFlags>({ flags: { input: '.kb/qa/ci', json: true } }),
    );
    expect(cliOverview).toMatchObject({
      runsAnalyzed: 0,
      slo: { overallStatus: 'WARN', cacheUsage: { gb: 4.8 } },
    });

    const restOverview = await ciOverviewHandler.execute(ctx as unknown as PluginContextV3, undefined);
    expect(restOverview).toMatchObject({
      runsAnalyzed: 0,
      slo: { overallStatus: 'WARN', metrics: [{ id: 'mq_first_pass_rate_pct' }, { id: 'cache_usage_gb' }] },
    });
  });

  it('exits after --slo-snapshot ingest even when GITHUB_REPOSITORY is set', async () => {
    process.env.GITHUB_REPOSITORY = 'kb-labs-team/kb-labs';
    const db = new InMemoryDocumentDatabase();
    const { ui } = createCapturedUI();
    const base = createMockContext({ ui, cwd });
    let shellCalled = false;
    const ctx = {
      ...base,
      host: 'cli',
      cwd,
      ui,
      tenantId: 't1',
      projectId: 'p1',
      platform: { ...base.platform, documentDatabase: db },
      api: {
        shell: {
          exec: async () => {
            shellCalled = true;
            return { ok: false, code: 1, stdout: '', stderr: 'should not invoke gh' };
          },
        },
      },
    } as unknown as PluginCommandContextV3;

    const snapPath = join(cwd, 'ci-slo-snapshot.json');
    writeFileSync(snapPath, JSON.stringify(sampleSnapshot));

    const res = await qaCiEvidenceSyncCommand.execute(
      ctx,
      mockCLIInput<QaCiEvidenceSyncFlags>({
        flags: { workflow: 'ci.yml', limit: 5, output: '.kb/qa/ci/evidence', 'slo-snapshot': snapPath, json: true },
      }),
    );
    expect(shellCalled).toBe(false);
    expect(res).toMatchObject({ overallStatus: 'WARN', metricsCount: 2, duplicate: false });
  });
});
