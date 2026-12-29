import { afterEach, describe, expect, it } from 'vitest';
import type { CommandFailure } from '@kb-labs/sdk';
import { mockCLIInput } from '@kb-labs/sdk/testing';
import debtListCommand from '../../src/cli/commands/debt-list.js';
import ratchetUpdateCommand from '../../src/cli/commands/ratchet-update.js';
import {
  DEFAULT_QUALITY_POLICY,
  QUALITY_CONFIG_SECTION,
  QUALITY_ERROR_CODES,
  type QualityDebtListResponse,
  type QualityPolicy,
  type RatchetMutationResponse,
} from '../../src/contracts/index.js';
import { createExecutionEnv, loadQualityPolicy, serializeQualityPolicy } from '../../src/core/index.js';
import providersRefreshHandler from '../../src/rest/handlers/providers-refresh-handler.js';
import ratchetsPostHandler from '../../src/rest/handlers/ratchets-post-handler.js';
import settingsGetHandler from '../../src/rest/handlers/settings-get-handler.js';
import settingsPreviewHandler from '../../src/rest/handlers/settings-preview-handler.js';
import settingsPutHandler from '../../src/rest/handlers/settings-put-handler.js';
import standardsHandler from '../../src/rest/handlers/standards-handler.js';
import {
  createTempQualityWorkspace,
  makeTsCodeLines,
  type TempQualityWorkspace,
} from '../helpers/real-git-env.js';

function assertAllNestedKeysSorted(value: unknown, trail = 'root'): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertAllNestedKeysSorted(item, `${trail}[${index}]`));
    return;
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    expect(keys, `Expected lexicographically sorted keys at ${trail}`).toEqual([...keys].sort());
    for (const key of keys) {
      assertAllNestedKeysSorted(record[key], `${trail}.${key}`);
    }
  }
}

describe('S-475.4 — Settings 3-case preview, canonical policy persistence, anti-whack-a-mole scoped ceilings, external bridges, and RBAC', () => {
  const workspaces: TempQualityWorkspace[] = [];

  afterEach(async () => {
    while (workspaces.length > 0) {
      await workspaces.pop()!.cleanup();
    }
  });

  // case: S-475.4
  it('evaluates side-effect-free 3-case budget previews, writes nested-sorted .kb/quality.json, blocks whack-a-mole tightening, prunes retired scopes, and reads external bridges', async () => {
    const knipInvocations: string[][] = [];
    const ws = await createTempQualityWorkspace({
      role: 'project-admin',
      shellInterceptor: (cmd, args) => {
        if (cmd === 'knip' || cmd.endsWith('/knip')) {
          knipInvocations.push(args);
          if (!args.includes('--reporter') || !args.includes('json')) {
            return {
              code: 2,
              stdout: '',
              stderr: 'expected --reporter json flag',
              ok: false,
            };
          }
          return {
            code: 1,
            stdout: JSON.stringify({
              files: ['src/dead.ts'],
              issues: [{ file: 'src/z-first.ts', exports: [{ name: 'unusedHelper', line: 3 }] }],
            }),
            stderr: '',
            ok: false,
          };
        }
        return null;
      },
    });
    workspaces.push(ws);

    // Seed 2 oversized prod files in reverse lexical order (`src/z-first.ts` = 120 lines, `src/a-second.ts` = 95 lines)
    // plus clean `src/c-clean.ts` (20 lines) to verify nested `ratchets[id].entries` canonical key sorting!
    await ws.writeRawFile('src/z-first.ts', makeTsCodeLines(120));
    await ws.writeRawFile('src/a-second.ts', makeTsCodeLines(95));
    await ws.writeRawFile('src/c-clean.ts', makeTsCodeLines(20));
    await ws.writeRawFile('src/dead.ts', 'export const orphan = 1;\n');
    await ws.writeRawFile('knip.json', '{}');

    // External baselines exercising all 3 adapter kinds: metric-map, array-map, array-field
    await ws.writeRawFile(
      'baselines/metrics.json',
      JSON.stringify({ entries: { 'src/z-first.ts': { legacySelect: 2, rawButton: 1 } } }),
    );
    await ws.writeRawFile(
      'baselines/array-map.json',
      JSON.stringify({ entries: { '@acme/pkg': ['cmd-a', 'cmd-b'] } }),
    );
    await ws.writeRawFile(
      'baselines/array-field.json',
      JSON.stringify({ exceptions: [{ rule: 'dep-dir', package: '@acme/pkg', target: 'core' }] }),
    );

    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: seed repo for governance']);

    const initialSettings = await settingsGetHandler.execute(ws.ctx, {});
    expect(initialSettings.hasCustomConfig).toBe(false);
    expect(initialSettings.configSection).toBe(QUALITY_CONFIG_SECTION);
    expect(initialSettings.policy.budgets.prodFileLines.error).toBe(900);
    expect(await ws.rawFileExists('.kb/quality.json')).toBe(false);

    // Case 1 Preview: Lowering prod error budget 900 -> 80 creates 2 violations -> 'offer-freeze' (ceiling 2)
    // Verify ZERO disk or DB side effects!
    const previewFreeze = await settingsPreviewHandler.execute(ws.ctx, {
      body: {
        budgets: {
          prodFileLines: { warn: 50, error: 80 },
          testFileLines: { warn: 200, error: 300 },
          maxNestingWarn: 6,
        },
      },
    });
    expect(previewFreeze.prodErrorCount).toBe(2);
    expect(previewFreeze.transition).toEqual({
      kind: 'offer-freeze',
      recommendedCeiling: 2,
      deltaFiles: 2,
    });
    expect(await ws.rawFileExists('.kb/quality.json')).toBe(false);

    // Apply settings with applyCeilingTransition: 'freeze' + externalRatchets
    const updatedPolicyInput: QualityPolicy = {
      ...DEFAULT_QUALITY_POLICY,
      budgets: {
        prodFileLines: { warn: 50, error: 80 },
        testFileLines: { warn: 200, error: 300 },
        maxNestingWarn: 6,
      },
      externalRatchets: [
        { id: 'ext:metrics', title: 'UI Metrics Baseline', path: 'baselines/metrics.json', adapter: 'metric-map' },
        { id: 'ext:array-map', title: 'Command Coverage', path: 'baselines/array-map.json', adapter: 'array-map' },
        {
          id: 'ext:array-field',
          title: 'Boundary Exceptions',
          path: 'baselines/array-field.json',
          adapter: 'array-field',
          field: 'exceptions',
        },
      ],
    };

    const putRes = await settingsPutHandler.execute(ws.ctx, {
      body: {
        policy: updatedPolicyInput,
        applyCeilingTransition: 'freeze',
      },
    });
    expect(putRes.ok).toBe(true);
    expect(putRes.configSection).toBe(QUALITY_CONFIG_SECTION);
    expect(putRes.policy.ratchets['budgets:prod-file-error']?.ceilingTotal).toBe(2);
    expect(putRes.policy.ratchets['budgets:prod-file-error']?.entries).toEqual({
      'src/a-second.ts': 1,
      'src/z-first.ts': 1,
    });
    expect(await ws.rawFileExists('.kb/quality.json')).toBe(false);

    // Verify deterministic nested canonical key-sorted JSON serialization & persisted documentDatabase policy!
    const env = await createExecutionEnv(ws.ctx);
    const rawSavedPolicy = serializeQualityPolicy((await loadQualityPolicy(env)).policy);
    expect(rawSavedPolicy.endsWith('\n')).toBe(true);
    const parsedSavedPolicy = JSON.parse(rawSavedPolicy) as QualityPolicy;
    assertAllNestedKeysSorted(parsedSavedPolicy);
    expect(Object.keys(parsedSavedPolicy.ratchets['budgets:prod-file-error']?.entries ?? {})).toEqual([
      'src/a-second.ts',
      'src/z-first.ts',
    ]);

    // Case 2 Preview: Raising prod error budget 80 -> 100 drops violations 2 -> 1 (< ceiling 2) -> 'offer-tighten'
    const previewTighten = await settingsPreviewHandler.execute(ws.ctx, {
      body: {
        budgets: {
          prodFileLines: { warn: 60, error: 100 },
          testFileLines: { warn: 200, error: 300 },
          maxNestingWarn: 6,
        },
      },
    });
    expect(previewTighten.prodErrorCount).toBe(1);
    expect(previewTighten.existingProdCeiling).toBe(2);
    expect(previewTighten.transition).toMatchObject({
      kind: 'offer-tighten',
      recommendedCeiling: 1,
    });
    expect(serializeQualityPolicy((await loadQualityPolicy(env)).policy)).toBe(rawSavedPolicy);

    // Case 3 Preview: Raising prod error budget 80 -> 150 drops violations to 0 while ceiling is 2 -> 'offer-lock-strict'
    const previewStrict = await settingsPreviewHandler.execute(ws.ctx, {
      body: {
        budgets: {
          prodFileLines: { warn: 100, error: 150 },
          testFileLines: { warn: 200, error: 300 },
          maxNestingWarn: 6,
        },
      },
    });
    expect(previewStrict.prodErrorCount).toBe(0);
    expect(previewStrict.transition).toMatchObject({
      kind: 'offer-lock-strict',
      recommendedCeiling: 0,
    });
    expect(serializeQualityPolicy((await loadQualityPolicy(env)).policy)).toBe(rawSavedPolicy);

    // Anti-whack-a-mole enforcement:
    // Shrink `src/a-second.ts` below 80 (-1), BUT bloat unlisted clean file `src/c-clean.ts` to 90 (+1)!
    // Total count stays 2 (flat === ceiling 2), yet scoped ceiling flags `src/c-clean.ts` (`newBreachCount: 1`)!
    await ws.writeRawFile('src/a-second.ts', makeTsCodeLines(30));
    await ws.writeRawFile('src/c-clean.ts', makeTsCodeLines(90));
    await ws.cache.clear();

    const breachedStandards = await standardsHandler.execute(ws.ctx, {});
    const prodBudgetStd = breachedStandards.standards.find((s) => s.id === 'budgets:prod-file-error');
    expect(prodBudgetStd).toMatchObject({
      currentCount: 2,
      ceilingCount: 2,
      newBreachCount: 1,
      status: 'breached',
    });

    // Verify all 3 external ratchet adapters parsed exact counts (3, 2, 1)
    expect(breachedStandards.standards.find((s) => s.id === 'ext:metrics')?.currentCount).toBe(3);
    expect(breachedStandards.standards.find((s) => s.id === 'ext:array-map')?.currentCount).toBe(2);
    expect(breachedStandards.standards.find((s) => s.id === 'ext:array-field')?.currentCount).toBe(1);

    // Developer attempting `tighten` OR `lock-strict` while unlisted breach exists MUST be rejected with 400 KB_RUNTIME_INPUT_INVALID and unchanged policy bytes!
    const devCtx = ws.withRole('developer');
    await expect(
      ratchetsPostHandler.execute(devCtx.ctx, {
        body: { action: 'tighten', standardId: 'budgets:prod-file-error' },
      }),
    ).rejects.toMatchObject({
      code: QUALITY_ERROR_CODES.INVALID_INPUT,
      statusCode: 400,
    });
    expect(serializeQualityPolicy((await loadQualityPolicy(env)).policy)).toBe(rawSavedPolicy);

    await expect(
      ratchetsPostHandler.execute(devCtx.ctx, {
        body: { action: 'lock-strict', standardId: 'budgets:prod-file-error' },
      }),
    ).rejects.toMatchObject({
      code: QUALITY_ERROR_CODES.INVALID_INPUT,
      statusCode: 400,
    });
    expect(serializeQualityPolicy((await loadQualityPolicy(env)).policy)).toBe(rawSavedPolicy);

    const whackCliTighten = (await ratchetUpdateCommand.execute(
      devCtx.cliCtx,
      mockCLIInput({ flags: { mode: 'tighten', standard: 'budgets:prod-file-error', json: true } }),
    )) as CommandFailure;
    expect(whackCliTighten.ok).toBe(false);
    expect(whackCliTighten.error.code).toBe(QUALITY_ERROR_CODES.INVALID_INPUT);
    expect(serializeQualityPolicy((await loadQualityPolicy(env)).policy)).toBe(rawSavedPolicy);

    // Fix `src/c-clean.ts` back to 20 lines so total violations drop to 1 (ONLY `src/z-first.ts`)
    await ws.writeRawFile('src/c-clean.ts', makeTsCodeLines(20));
    await ws.cache.clear();

    // Verify strict Knip flags & exact dead-code debt items
    const debtBeforeTighten = (await debtListCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { kind: 'dead-code', json: true } }),
    )) as QualityDebtListResponse;
    expect(knipInvocations.length).toBeGreaterThanOrEqual(1);
    expect(debtBeforeTighten.totalCount).toBe(2);
    expect(debtBeforeTighten.items.every((item) => item.category === 'dead-code')).toBe(true);
    expect(debtBeforeTighten.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ category: 'dead-code', path: 'src/dead.ts' }),
        expect.objectContaining({ category: 'dead-code', path: 'src/z-first.ts' }),
      ]),
    );
    expect(debtBeforeTighten.items.some((item) => JSON.stringify(item).includes('unusedHelper'))).toBe(true);

    // Rejecting `lock-strict` while 1 violation remains (`src/z-first.ts`)
    await expect(
      ratchetsPostHandler.execute(devCtx.ctx, {
        body: { action: 'lock-strict', standardId: 'budgets:prod-file-error' },
      }),
    ).rejects.toMatchObject({
      code: QUALITY_ERROR_CODES.INVALID_INPUT,
      statusCode: 400,
    });
    expect(serializeQualityPolicy((await loadQualityPolicy(env)).policy)).toBe(rawSavedPolicy);

    // Rejecting `tighten` on a standard without an existing ceiling (`budgets:test-file-error`)
    await expect(
      ratchetsPostHandler.execute(devCtx.ctx, {
        body: { action: 'tighten', standardId: 'budgets:test-file-error' },
      }),
    ).rejects.toMatchObject({
      code: QUALITY_ERROR_CODES.INVALID_INPUT,
      statusCode: 400,
    });
    expect(serializeQualityPolicy((await loadQualityPolicy(env)).policy)).toBe(rawSavedPolicy);

    // Valid `tighten` (2 -> 1) by developer prunes retired `src/a-second.ts` immediately!
    const tightenCli = (await ratchetUpdateCommand.execute(
      devCtx.cliCtx,
      mockCLIInput({
        flags: {
          mode: 'tighten',
          standard: 'budgets:prod-file-error',
          json: true,
        },
      }),
    )) as RatchetMutationResponse;
    expect(tightenCli.ok).toBe(true);
    expect(tightenCli.previousCeiling).toBe(2);
    expect(tightenCli.newCeiling).toBe(1);

    const policyAfterTighten = JSON.parse(serializeQualityPolicy((await loadQualityPolicy(env)).policy)) as QualityPolicy;
    assertAllNestedKeysSorted(policyAfterTighten);
    expect(policyAfterTighten.ratchets['budgets:prod-file-error']?.ceilingTotal).toBe(1);
    expect(policyAfterTighten.ratchets['budgets:prod-file-error']?.entries).toEqual({
      'src/z-first.ts': 1,
    });

    // Shrink `src/z-first.ts` to 20 lines (0 violations remaining) and `lock-strict` (0) as developer via REST
    await ws.writeRawFile('src/z-first.ts', makeTsCodeLines(20));
    await ws.cache.clear();

    const lockRes = await ratchetsPostHandler.execute(devCtx.ctx, {
      body: {
        action: 'lock-strict',
        standardId: 'budgets:prod-file-error',
      },
    });
    expect(lockRes.ok).toBe(true);
    expect(lockRes.previousCeiling).toBe(1);
    expect(lockRes.newCeiling).toBe(0);

    const afterLockPolicy = (await loadQualityPolicy(env)).policy;
    expect(afterLockPolicy.ratchets['budgets:prod-file-error']).toBeUndefined();
    expect(await ws.rawFileExists('.kb/quality.json')).toBe(false);
  });

  // case: S-475.4
  it('enforces the full viewer / developer / project-admin RBAC matrix with zero side effects on 403 and supports read-only workspace filesystems', async () => {
    let knipExecCount = 0;
    let knipOrphanFiles = ['src/orphan-v1.ts'];

    const ws = await createTempQualityWorkspace({
      role: 'project-admin',
      shellInterceptor: (cmd) => {
        if (cmd === 'knip' || cmd.endsWith('/knip')) {
          knipExecCount += 1;
          return {
            code: knipOrphanFiles.length > 0 ? 1 : 0,
            stdout: JSON.stringify({ files: knipOrphanFiles, issues: [] }),
            stderr: '',
            ok: knipOrphanFiles.length === 0,
          };
        }
        return null;
      },
    });
    workspaces.push(ws);

    await ws.writeRawFile('knip.json', '{}\n');
    await ws.writeRawFile('src/oversized.ts', makeTsCodeLines(100));
    await ws.writeRawFile('src/orphan-v1.ts', 'export const v1 = 1;\n');
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: initial oversized file']);

    // Project admin saves budget (warn: 50, error: 80) without freezing first, then freezes via CLI to verify admin CLI freeze!
    await settingsPutHandler.execute(ws.ctx, {
      body: {
        policy: {
          ...DEFAULT_QUALITY_POLICY,
          budgets: {
            prodFileLines: { warn: 50, error: 80 },
            testFileLines: { warn: 200, error: 300 },
            maxNestingWarn: 6,
          },
        },
      },
    });

    const adminFreezeCli = (await ratchetUpdateCommand.execute(
      ws.cliCtx,
      mockCLIInput({
        flags: {
          mode: 'freeze',
          standard: 'budgets:prod-file-error',
          reason: 'Admin initial freeze',
          json: true,
        },
      }),
    )) as RatchetMutationResponse;
    expect(adminFreezeCli.ok).toBe(true);
    expect(adminFreezeCli.newCeiling).toBe(1);

    const env = await createExecutionEnv(ws.ctx);
    const baselinePolicyBytes = serializeQualityPolicy((await loadQualityPolicy(env)).policy);

    // 1. `viewer`: can read settings, but EVERY mutation, preview, and provider refresh rejects with 403 KB_AUTH_FORBIDDEN,
    //    zero provider shell execution, and 100% unchanged persisted policy!
    const viewer = ws.withRole('viewer');
    const viewerRead = await settingsGetHandler.execute(viewer.ctx, {});
    expect(viewerRead.hasCustomConfig).toBe(true);
    expect(viewerRead.policy.ratchets['budgets:prod-file-error']?.ceilingTotal).toBe(1);

    await expect(providersRefreshHandler.execute(viewer.ctx, { body: { provider: 'knip' } })).rejects.toMatchObject({
      code: 'KB_AUTH_FORBIDDEN',
      statusCode: 403,
    });
    expect(knipExecCount).toBe(0);
    expect(serializeQualityPolicy((await loadQualityPolicy(env)).policy)).toBe(baselinePolicyBytes);

    await expect(
      settingsPreviewHandler.execute(viewer.ctx, { body: { budgets: DEFAULT_QUALITY_POLICY.budgets } }),
    ).rejects.toMatchObject({
      code: 'KB_AUTH_FORBIDDEN',
      statusCode: 403,
    });
    expect(serializeQualityPolicy((await loadQualityPolicy(env)).policy)).toBe(baselinePolicyBytes);

    await expect(
      settingsPutHandler.execute(viewer.ctx, { body: { policy: DEFAULT_QUALITY_POLICY } }),
    ).rejects.toMatchObject({
      code: 'KB_AUTH_FORBIDDEN',
      statusCode: 403,
    });
    expect(serializeQualityPolicy((await loadQualityPolicy(env)).policy)).toBe(baselinePolicyBytes);

    for (const action of ['tighten', 'freeze', 'lock-strict'] as const) {
      await expect(
        ratchetsPostHandler.execute(viewer.ctx, {
          body: { action, standardId: 'budgets:prod-file-error' },
        }),
      ).rejects.toMatchObject({
        code: 'KB_AUTH_FORBIDDEN',
        statusCode: 403,
      });
      expect(serializeQualityPolicy((await loadQualityPolicy(env)).policy)).toBe(baselinePolicyBytes);
    }

    const viewerTightenCli = (await ratchetUpdateCommand.execute(
      viewer.cliCtx,
      mockCLIInput({ flags: { mode: 'tighten', standard: 'budgets:prod-file-error', json: true } }),
    )) as CommandFailure;
    expect(viewerTightenCli.ok).toBe(false);
    expect(viewerTightenCli.error.code).toBe('KB_AUTH_FORBIDDEN');
    expect(serializeQualityPolicy((await loadQualityPolicy(env)).policy)).toBe(baselinePolicyBytes);

    // 2. `developer`: CAN read settings & refresh providers (observably updating Knip findings!),
    //    but gets 403 KB_AUTH_FORBIDDEN on preview, PUT /settings, and freeze with zero policy mutations!
    const developer = ws.withRole('developer');
    const devRead = await settingsGetHandler.execute(developer.ctx, {});
    expect(devRead.hasCustomConfig).toBe(true);

    const refreshV1 = await providersRefreshHandler.execute(developer.ctx, { body: { provider: 'knip' } });
    expect(refreshV1.ok).toBe(true);
    expect(knipExecCount).toBe(1);
    const stdAfterRefreshV1 = await standardsHandler.execute(developer.ctx, {});
    const knipFilesStdV1 = stdAfterRefreshV1.standards.find((s) => s.provider === 'knip' && s.id.includes('file'));
    expect(knipFilesStdV1).toBeDefined();
    expect(knipFilesStdV1?.currentCount).toBe(1);
    expect(knipFilesStdV1?.status).toBe('breached');

    // Change underlying Knip findings and refresh again as developer -> proves refresh actually re-scans!
    knipOrphanFiles = [];
    await providersRefreshHandler.execute(developer.ctx, { body: { provider: 'knip' } });
    expect(knipExecCount).toBe(2);
    const stdAfterRefreshV2 = await standardsHandler.execute(developer.ctx, {});
    const knipFilesStdV2 = stdAfterRefreshV2.standards.find((s) => s.id === knipFilesStdV1?.id);
    expect(knipFilesStdV2?.currentCount).toBe(0);
    expect(knipFilesStdV2?.status).toBe('met');

    await expect(
      settingsPreviewHandler.execute(developer.ctx, { body: { budgets: DEFAULT_QUALITY_POLICY.budgets } }),
    ).rejects.toMatchObject({
      code: 'KB_AUTH_FORBIDDEN',
      statusCode: 403,
    });
    expect(serializeQualityPolicy((await loadQualityPolicy(env)).policy)).toBe(baselinePolicyBytes);

    await expect(
      settingsPutHandler.execute(developer.ctx, { body: { policy: DEFAULT_QUALITY_POLICY } }),
    ).rejects.toMatchObject({
      code: 'KB_AUTH_FORBIDDEN',
      statusCode: 403,
    });
    expect(serializeQualityPolicy((await loadQualityPolicy(env)).policy)).toBe(baselinePolicyBytes);

    await expect(
      ratchetsPostHandler.execute(developer.ctx, {
        body: { action: 'freeze', standardId: 'budgets:prod-file-error' },
      }),
    ).rejects.toMatchObject({
      code: 'KB_AUTH_FORBIDDEN',
      statusCode: 403,
    });
    expect(serializeQualityPolicy((await loadQualityPolicy(env)).policy)).toBe(baselinePolicyBytes);

    const devFreezeCli = (await ratchetUpdateCommand.execute(
      developer.cliCtx,
      mockCLIInput({ flags: { mode: 'freeze', standard: 'budgets:prod-file-error', json: true } }),
    )) as CommandFailure;
    expect(devFreezeCli.ok).toBe(false);
    expect(devFreezeCli.error.code).toBe('KB_AUTH_FORBIDDEN');
    expect(serializeQualityPolicy((await loadQualityPolicy(env)).policy)).toBe(baselinePolicyBytes);

    // 3. Read-only workspace filesystem succeeds natively because settings & ratchets live in platform config / documentDatabase!
    const readonlyAdmin = ws.withRole('project-admin', { readOnlyWrites: true });
    const desiredReadonlyPolicy: QualityPolicy = {
      ...DEFAULT_QUALITY_POLICY,
      budgets: {
        prodFileLines: { warn: 60, error: 85 },
        testFileLines: { warn: 333, error: 444 },
        maxNestingWarn: 5,
      },
    };
    const roRestRes = await settingsPutHandler.execute(readonlyAdmin.ctx, {
      body: { policy: desiredReadonlyPolicy },
    });
    expect(roRestRes.ok).toBe(true);
    expect(roRestRes.configSection).toBe(QUALITY_CONFIG_SECTION);
    expect(roRestRes.policy.budgets).toEqual(desiredReadonlyPolicy.budgets);
    expect(await ws.rawFileExists('.kb/quality.json')).toBe(false);

    const roCliRes = (await ratchetUpdateCommand.execute(
      readonlyAdmin.cliCtx,
      mockCLIInput({ flags: { mode: 'freeze', standard: 'budgets:prod-file-error', json: true } }),
    )) as RatchetMutationResponse;
    expect(roCliRes.ok).toBe(true);
    expect(roCliRes.newCeiling).toBe(1);
    expect(await ws.rawFileExists('.kb/quality.json')).toBe(false);
  });
});
