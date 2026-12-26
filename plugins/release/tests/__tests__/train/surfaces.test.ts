import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';

let activeRepoRoot = '';

vi.mock('../../../src/shared/utils.js', () => ({
  findRepoRoot: vi.fn(async () => activeRepoRoot),
}));

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    findRepoRoot: vi.fn(async () => activeRepoRoot),
  };
});

import { manifest } from '../../../src/manifest.js';
import { RELEASE_TRAIN_MCP_TOOLS, invokeReleaseTrainMcpTool } from '../../../src/mcp/tools.js';
import {
  ReleaseTrainError,
  createApprovalBinding,
  loadTrainManifest,
  sha256Hex,
} from '../../../src/core/train/index.js';
import { formatTrainError } from '../../../src/cli/commands/train/helpers.js';
import trainPlanCli from '../../../src/cli/commands/train/plan.js';
import trainDryRunCli from '../../../src/cli/commands/train/dry-run.js';
import trainStatusCli from '../../../src/cli/commands/train/status.js';
import trainRunCli from '../../../src/cli/commands/train/run.js';
import trainPlanHandler from '../../../src/rest/handlers/train-plan-handler.js';
import trainDryRunHandler from '../../../src/rest/handlers/train-dry-run-handler.js';
import trainStatusHandler from '../../../src/rest/handlers/train-status-handler.js';
import trainRunHandler from '../../../src/rest/handlers/train-run-handler.js';
import trainRollbackHandler from '../../../src/rest/handlers/train-rollback-handler.js';

const tempDirs: string[] = [];

function setupTempRoot(): string {
  const root = join(tmpdir(), `kb-train-surfaces-${randomBytes(4).toString('hex')}`);
  tempDirs.push(root);
  mkdirSync(root, { recursive: true });
  activeRepoRoot = root;
  return root;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('release train surfaces — manifest, CLI, REST, MCP, credential hygiene', () => {
  it('registers all 7 train CLI commands and 7 train REST routes while preserving existing commands', () => {
    const cmdPaths = manifest.cli.commands.map((c) => c.path);
    expect(cmdPaths).toContain('release plan');
    expect(cmdPaths).toContain('release run');
    expect(cmdPaths).toContain('release status');
    expect(cmdPaths).toContain('release rollback');
    for (const trainCmd of [
      'release train plan',
      'release train changelog show',
      'release train dry run',
      'release train run',
      'release train status',
      'release train resume run',
      'release train rollback',
    ]) {
      expect(cmdPaths).toContain(trainCmd);
    }

    const routes = manifest.rest.routes.map((r) => `${r.method} ${r.path}`);
    expect(routes).toEqual(
      expect.arrayContaining([
        'POST /trains/plan',
        'GET /trains/:id/changelog',
        'POST /trains/:id/dry-run',
        'GET /trains/:id',
        'POST /trains/:id/run',
        'POST /trains/:id/resume',
        'POST /trains/:id/rollback',
      ]),
    );

    const mcpNames = RELEASE_TRAIN_MCP_TOOLS.map((t) => t.name);
    expect(mcpNames).toEqual([
      'release_train_plan',
      'release_train_changelog',
      'release_train_dry_run',
      'release_train_status',
      'release_train_run',
      'release_train_resume',
      'release_train_rollback',
    ]);
  });

  it('CLI commands return single JSON envelopes without wrapping result and honor --breaking flags', async () => {
    const repoRoot = setupTempRoot();
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: repoRoot });

    const planOut = await trainPlanCli.execute(
      ctx as never,
      mockCLIInput({
        flags: {
          channel: 'stable',
          version: '1.8.0',
          commit: 'a'.repeat(40),
          breaking: ['platform:schema upgrade'],
          json: true,
        },
      }),
    ) as { trainId: string; planSha256: string; compatibilityMatrix: { upgradeClass: string } };

    expect(planOut).not.toHaveProperty('result');
    expect(planOut.compatibilityMatrix.upgradeClass).toBe('breaking-migration');

    const dryRunOut = await trainDryRunCli.execute(
      ctx as never,
      mockCLIInput({ flags: { plan: planOut.trainId, json: true } }),
    ) as { zeroMutations: boolean; credentialsUsed: boolean };
    expect(dryRunOut.zeroMutations).toBe(true);
    expect(dryRunOut.credentialsUsed).toBe(false);

    const statusOut = await trainStatusCli.execute(
      ctx as never,
      mockCLIInput({ flags: { plan: planOut.trainId, json: true } }),
    ) as { state: string; trainId: string };
    expect(statusOut.trainId).toBe(planOut.trainId);
    expect(statusOut.state).toBe('rehearsed');

    // Without approval, train run MUST reject
    const denied = await trainRunCli.execute(
      ctx as never,
      mockCLIInput({ flags: { plan: planOut.trainId, json: true } }),
    ) as { ok: boolean; error: { code: string } };
    expect(denied.ok).toBe(false);
    expect(denied.error.code).toBe('TRAIN_APPROVAL_REQUIRED');
  });

  it('REST handlers share core logic, enforce approval binding, and reject credential fields', async () => {
    const repoRoot = setupTempRoot();
    const ctx = { cwd: repoRoot, platform: {} } as never;

    await expect(
      trainPlanHandler.execute(ctx, {
        query: {},
        params: {},
        body: {
          channel: 'canary',
          version: '1.8.0-canary.1',
          commit: 'b'.repeat(40),
          npm_token: ['npm', 'secretvalue1234567890123456'].join('_'),
        } as never,
      }),
    ).rejects.toThrow(/credential/i);

    const plan = await trainPlanHandler.execute(ctx, {
      query: {},
      params: {},
      body: {
        channel: 'canary',
        version: '1.8.0-canary.1',
        commit: 'b'.repeat(40),
        marketplace: [
          {
            package: '@kb-labs/mind',
            kind: 'plugin',
            baseVersion: '2.4.0',
            source: 'registry',
            sha256: sha256Hex('mind-rest'),
            integrity: 'sha256-rest==',
            fingerprint: 'fp-rest',
          },
        ],
        previousPointers: { 'platform.canary': '1.8.0-canary.0' },
      },
    });

    const dryRun = await trainDryRunHandler.execute(ctx, {
      query: {},
      params: { id: plan.trainId },
      body: undefined,
    });
    expect(dryRun.zeroMutations).toBe(true);

    const approval = createApprovalBinding(plan, 'reviewer@kb.labs');
    const runOut = await trainRunHandler.execute(ctx, {
      query: {},
      params: { id: plan.trainId },
      body: { approval },
    });
    expect(runOut.state).toBe('promoted');

    const status = await trainStatusHandler.execute(ctx, {
      query: {},
      params: { id: plan.trainId },
      body: undefined,
    });
    expect(status.state).toBe('promoted');

    const receipt = await trainRollbackHandler.execute(ctx, {
      query: {},
      params: { id: plan.trainId },
      body: { approval, reason: 'canary revert', requestedBy: 'reviewer@kb.labs' },
    });
    expect(receipt.state).toBe('rolled-back');
    expect(JSON.stringify(receipt)).not.toContain('npm_');
  });

  it('MCP tools let agents plan/dry-run/status freely while gating mutating run on human approval', async () => {
    const repoRoot = setupTempRoot();
    const plan = (await invokeReleaseTrainMcpTool(
      'release_train_plan',
      { repoRoot },
      {
        channel: 'canary',
        version: '1.8.0-canary.7',
        commit: 'c'.repeat(40),
      },
    )) as { trainId: string };

    const persisted = loadTrainManifest(repoRoot, plan.trainId)!;
    const dryRun = (await invokeReleaseTrainMcpTool(
      'release_train_dry_run',
      { repoRoot },
      { trainId: plan.trainId },
    )) as { zeroMutations: boolean };
    expect(dryRun.zeroMutations).toBe(true);

    await expect(
      invokeReleaseTrainMcpTool('release_train_run', { repoRoot }, { trainId: plan.trainId }),
    ).rejects.toThrow();

    const approval = createApprovalBinding(persisted, 'human-approver@kb.labs');
    const executed = (await invokeReleaseTrainMcpTool(
      'release_train_run',
      { repoRoot },
      { trainId: plan.trainId, approval },
    )) as { state: string };
    expect(executed.state).toBe('promoted');
  });

  it('formatTrainError always includes a non-empty hint for train and generic errors', () => {
    const trainErr = formatTrainError(new ReleaseTrainError('TRAIN_PLAN_TAMPERED', 'tampered'));
    expect(trainErr.code).toBe('TRAIN_PLAN_TAMPERED');
    expect(trainErr.hint.trim().length).toBeGreaterThan(0);

    const unknownTrainErr = formatTrainError(new ReleaseTrainError('TRAIN_CUSTOM_CODE', 'custom'));
    expect(unknownTrainErr.code).toBe('TRAIN_CUSTOM_CODE');
    expect(unknownTrainErr.hint.trim().length).toBeGreaterThan(0);

    const genericErr = formatTrainError(new Error('boom'));
    expect(genericErr.code).toBe('KB_RUNTIME_COMMAND_FAILED');
    expect(genericErr.message).toBe('boom');
    expect(genericErr.hint.trim().length).toBeGreaterThan(0);
  });
});
