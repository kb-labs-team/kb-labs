import { afterEach, describe, expect, it } from 'vitest';
import type { CommandFailure } from '@kb-labs/sdk';
import { mockCLIInput } from '@kb-labs/sdk/testing';
import ratchetUpdateCommand from '../../src/cli/commands/ratchet-update.js';
import {
  DEFAULT_QUALITY_POLICY,
  QUALITY_CONFIG_SECTION,
  type QualityPolicy,
  type RatchetMutationResponse,
} from '../../src/contracts/index.js';
import { createExecutionEnv, loadQualityPolicy } from '../../src/core/index.js';
import {
  createTempQualityWorkspace,
  makeTsCodeLines,
  type TempQualityWorkspace,
} from '../helpers/real-git-env.js';

describe('S-475.4 — CLI `kb quality ratchet update`', () => {
  const workspaces: TempQualityWorkspace[] = [];

  afterEach(async () => {
    while (workspaces.length > 0) {
      await workspaces.pop()!.cleanup();
    }
  });

  // case: S-475.4
  it('executes `--action freeze|tighten|lock-strict` lifecycle in project documentDatabase without touching the Git working tree', async () => {
    const ws = await createTempQualityWorkspace({ role: 'project-admin' });
    workspaces.push(ws);

    const policy: QualityPolicy = {
      ...DEFAULT_QUALITY_POLICY,
      budgets: {
        prodFileLines: { warn: 20, error: 40 },
        testFileLines: { warn: 80, error: 120 },
        maxNestingWarn: 5,
      },
    };
    ws.setPluginConfig(policy as unknown as Record<string, unknown>);
    await ws.writeRawFile('src/b-legacy.ts', makeTsCodeLines(48, 'export const b_'));
    await ws.writeRawFile('src/a-legacy.ts', makeTsCodeLines(44, 'export const a_'));
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: seed oversized legacy files']);

    const freezeRes = (await ratchetUpdateCommand.execute(
      ws.cliCtx,
      mockCLIInput({
        flags: {
          action: 'freeze',
          standard: 'budgets:prod-file-error',
          reason: 'Q1 decomposition freeze',
          json: true,
        },
      }),
    )) as RatchetMutationResponse;
    expect(freezeRes).toMatchObject({
      ok: true,
      standardId: 'budgets:prod-file-error',
      previousCeiling: null,
      newCeiling: 2,
      configSection: QUALITY_CONFIG_SECTION,
    });
    expect(await ws.rawFileExists('.kb/quality.json')).toBe(false);
    expect(ws.git(['status', '--porcelain']).trim()).toBe('');

    const env = await createExecutionEnv(ws.ctx);
    const afterFreeze = (await loadQualityPolicy(env)).policy;
    expect(afterFreeze.ratchets['budgets:prod-file-error']?.entries).toEqual({
      'src/a-legacy.ts': 1,
      'src/b-legacy.ts': 1,
    });

    const dev = ws.withRole('developer');
    await ws.writeRawFile('src/a-legacy.ts', makeTsCodeLines(15, 'export const a_'));
    await ws.cache.clear();

    const tightenRes = (await ratchetUpdateCommand.execute(
      dev.cliCtx,
      mockCLIInput({ flags: { action: 'tighten', standard: 'budgets:prod-file-error', json: true } }),
    )) as RatchetMutationResponse;
    expect(tightenRes).toMatchObject({ ok: true, previousCeiling: 2, newCeiling: 1 });

    await ws.writeRawFile('src/b-legacy.ts', makeTsCodeLines(12, 'export const b_'));
    await ws.cache.clear();

    const lockRes = (await ratchetUpdateCommand.execute(
      dev.cliCtx,
      mockCLIInput({ flags: { action: 'lock-strict', standard: 'budgets:prod-file-error' } }),
    )) as RatchetMutationResponse;
    expect(lockRes).toMatchObject({ ok: true, previousCeiling: 1, newCeiling: 0 });
    expect(dev.cliCtx.ui.success).toHaveBeenCalledTimes(1);

    const afterLock = (await loadQualityPolicy(env)).policy;
    expect(afterLock.ratchets['budgets:prod-file-error']).toBeUndefined();
    expect(await ws.rawFileExists('.kb/quality.json')).toBe(false);
  });

  // case: S-475.4
  it('enforces viewer/developer RBAC on `freeze` with 0 mutations and succeeds even on read-only workspace filesystems', async () => {
    const ws = await createTempQualityWorkspace({ role: 'project-admin' });
    workspaces.push(ws);

    const seedPolicy: QualityPolicy = {
      ...DEFAULT_QUALITY_POLICY,
      budgets: { prodFileLines: { warn: 20, error: 40 }, testFileLines: { warn: 80, error: 120 }, maxNestingWarn: 5 },
    };
    ws.setPluginConfig(seedPolicy as unknown as Record<string, unknown>);
    await ws.writeRawFile('src/oversized.ts', makeTsCodeLines(50));
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: seed oversized']);
    const env = await createExecutionEnv(ws.ctx);

    for (const role of ['viewer', 'developer'] as const) {
      const actor = ws.withRole(role);
      const res = (await ratchetUpdateCommand.execute(
        actor.cliCtx,
        mockCLIInput({ flags: { action: 'freeze', standard: 'budgets:prod-file-error', json: true } }),
      )) as CommandFailure;
      expect(res.ok).toBe(false);
      expect(res.error.code).toBe('KB_AUTH_FORBIDDEN');
      expect((await loadQualityPolicy(env)).policy.ratchets).toEqual({});
    }

    const roAdmin = ws.withRole('project-admin', { readOnlyWrites: true });
    const roRes = (await ratchetUpdateCommand.execute(
      roAdmin.cliCtx,
      mockCLIInput({ flags: { action: 'freeze', standard: 'budgets:prod-file-error', json: true } }),
    )) as RatchetMutationResponse;
    expect(roRes).toMatchObject({ ok: true, newCeiling: 1, configSection: QUALITY_CONFIG_SECTION });
    expect((await loadQualityPolicy(env)).policy.ratchets['budgets:prod-file-error']?.ceilingTotal).toBe(1);
    expect(await ws.rawFileExists('.kb/quality.json')).toBe(false);
  });
});
