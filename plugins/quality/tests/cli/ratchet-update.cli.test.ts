import { afterEach, describe, expect, it } from 'vitest';
import type { CommandFailure } from '@kb-labs/sdk';
import { mockCLIInput } from '@kb-labs/sdk/testing';
import ratchetUpdateCommand from '../../src/cli/commands/ratchet-update.js';
import {
  DEFAULT_QUALITY_POLICY,
  QUALITY_ERROR_CODES,
  QUALITY_POLICY_PATH,
  type QualityPolicy,
  type RatchetMutationResponse,
} from '../../src/contracts/index.js';
import { serializeQualityPolicy } from '../../src/core/index.js';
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
  it('executes `--action freeze|tighten|lock-strict` lifecycle and persists deterministic `.kb/quality.json`', async () => {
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
    await ws.writeRawFile(QUALITY_POLICY_PATH, serializeQualityPolicy(policy));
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
      isWorkspaceWritable: true,
    });

    const afterFreeze = JSON.parse(await ws.readRawFile(QUALITY_POLICY_PATH)) as QualityPolicy;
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

    const afterLock = JSON.parse(await ws.readRawFile(QUALITY_POLICY_PATH)) as QualityPolicy;
    expect(afterLock.ratchets['budgets:prod-file-error']).toBeUndefined();
  });

  // case: S-475.4
  it('enforces viewer/developer RBAC on `freeze` with 0 `.kb/quality.json` mutations and fails with `QUALITY_POLICY_READONLY` on read-only FS', async () => {
    const ws = await createTempQualityWorkspace({ role: 'project-admin' });
    workspaces.push(ws);

    const seedPolicy: QualityPolicy = {
      ...DEFAULT_QUALITY_POLICY,
      budgets: { prodFileLines: { warn: 20, error: 40 }, testFileLines: { warn: 80, error: 120 }, maxNestingWarn: 5 },
    };
    const baselineBytes = serializeQualityPolicy(seedPolicy);
    await ws.writeRawFile(QUALITY_POLICY_PATH, baselineBytes);
    await ws.writeRawFile('src/oversized.ts', makeTsCodeLines(50));
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: seed oversized']);

    for (const role of ['viewer', 'developer'] as const) {
      const actor = ws.withRole(role);
      const res = (await ratchetUpdateCommand.execute(
        actor.cliCtx,
        mockCLIInput({ flags: { action: 'freeze', standard: 'budgets:prod-file-error', json: true } }),
      )) as CommandFailure;
      expect(res.ok).toBe(false);
      expect(res.error.code).toBe('KB_AUTH_FORBIDDEN');
      expect(await ws.readRawFile(QUALITY_POLICY_PATH)).toBe(baselineBytes);
    }

    const roAdmin = ws.withRole('project-admin', { readOnlyWrites: true });
    const roRes = (await ratchetUpdateCommand.execute(
      roAdmin.cliCtx,
      mockCLIInput({ flags: { action: 'freeze', standard: 'budgets:prod-file-error', json: true } }),
    )) as CommandFailure;
    expect(roRes.ok).toBe(false);
    expect(roRes.error.code).toBe(QUALITY_ERROR_CODES.POLICY_READONLY);
    expect(await ws.readRawFile(QUALITY_POLICY_PATH)).toBe(baselineBytes);
  });
});
