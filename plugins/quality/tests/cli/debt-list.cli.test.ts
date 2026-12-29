import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CommandFailure } from '@kb-labs/sdk';
import { mockCLIInput } from '@kb-labs/sdk/testing';
import debtListCommand from '../../src/cli/commands/debt-list.js';
import {
  DEFAULT_QUALITY_POLICY,
  QUALITY_ERROR_CODES,
  QUALITY_POLICY_PATH,
  type QualityDebtListResponse,
  type QualityPolicy,
} from '../../src/contracts/index.js';
import { serializeQualityPolicy } from '../../src/core/index.js';
import {
  createTempQualityWorkspace,
  makeTsCodeLines,
  type TempQualityWorkspace,
} from '../helpers/real-git-env.js';

describe('S-475.4 — CLI `kb quality debt list`', () => {
  const workspaces: TempQualityWorkspace[] = [];

  afterEach(async () => {
    while (workspaces.length > 0) {
      await workspaces.pop()!.cleanup();
    }
  });

  // case: S-475.4
  it('filters debt items across `--kind all|hotspots|ratchets|dead-code`, `--zone`, `--limit`, and renders human UI', async () => {
    const ws = await createTempQualityWorkspace({
      shellInterceptor: (cmd, args) => {
        if ((cmd === 'knip' || cmd.endsWith('/knip')) && args.includes('--reporter') && args.includes('json')) {
          return {
            code: 1,
            stdout: JSON.stringify({ files: ['src/ui/orphan.ts'], issues: [] }),
            stderr: '',
            ok: false,
          };
        }
        return null;
      },
    });
    workspaces.push(ws);

    const policy: QualityPolicy = {
      ...DEFAULT_QUALITY_POLICY,
      budgets: {
        prodFileLines: { warn: 20, error: 40 },
        testFileLines: { warn: 80, error: 120 },
        maxNestingWarn: 5,
      },
      zones: [
        { id: 'core', label: 'Core', globs: ['src/core/**'], layer: 0 },
        { id: 'ui', label: 'UI', globs: ['src/ui/**'], layer: 1 },
      ],
      ratchets: {
        'budgets:prod-file-error': {
          granularity: 'scoped',
          initialTotal: 1,
          ceilingTotal: 1,
          lockedAt: '2026-12-29T00:00:00.000Z',
          entries: { 'src/core/legacy.ts': 1 },
        },
      },
    };

    await ws.writeRawFile(QUALITY_POLICY_PATH, serializeQualityPolicy(policy));
    await ws.writeRawFile('knip.json', '{}\n');
    await ws.writeRawFile('src/core/legacy.ts', makeTsCodeLines(48, 'export const leg_'));
    await ws.writeRawFile('src/ui/heavy.ts', makeTsCodeLines(26, 'export const ui_'));
    await ws.writeRawFile('src/ui/orphan.ts', 'export const unusedVal = 1;\n');
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: seed debt categories across zones']);

    const hotspotsOnly = (await debtListCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { kind: 'hotspots', json: true } }),
    )) as QualityDebtListResponse;
    expect(hotspotsOnly.kind).toBe('hotspots');
    expect(hotspotsOnly.items.every((i) => i.category === 'hotspot')).toBe(true);
    expect(hotspotsOnly.items.map((i) => i.path)).toEqual(
      expect.arrayContaining(['src/core/legacy.ts', 'src/ui/heavy.ts']),
    );
    expect(ws.cliCtx.ui.sideBox).not.toHaveBeenCalled();

    const ratchetsOnly = (await debtListCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { kind: 'ratchets', json: true } }),
    )) as QualityDebtListResponse;
    expect(ratchetsOnly.items).toHaveLength(1);
    expect(ratchetsOnly.items[0]).toMatchObject({
      category: 'ceiling',
      standardId: 'budgets:prod-file-error',
      path: 'src/core/legacy.ts',
    });

    const deadCodeOnly = (await debtListCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { kind: 'dead-code', json: true } }),
    )) as QualityDebtListResponse;
    expect(deadCodeOnly.items).toEqual([
      expect.objectContaining({ category: 'dead-code', path: 'src/ui/orphan.ts', zoneId: 'ui' }),
    ]);

    const zoneFiltered = (await debtListCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { kind: 'all', zone: 'ui', json: true } }),
    )) as QualityDebtListResponse;
    expect(zoneFiltered.items.length).toBeGreaterThanOrEqual(2);
    expect(zoneFiltered.items.every((i) => i.zoneId === 'ui')).toBe(true);

    const limitedHuman = (await debtListCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { kind: 'all', limit: 1 } }),
    )) as QualityDebtListResponse;
    expect(limitedHuman.totalCount).toBeGreaterThanOrEqual(3);
    expect(limitedHuman.items).toHaveLength(1);
    expect(limitedHuman.items[0]?.rank).toBe(1);
    expect(vi.mocked(ws.cliCtx.ui.sideBox)).toHaveBeenCalledTimes(1);
  });

  // case: S-475.4
  it('rejects invalid `--kind` values with `KB_RUNTIME_INPUT_INVALID`', async () => {
    const ws = await createTempQualityWorkspace();
    workspaces.push(ws);

    const invalidRes = (await debtListCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { kind: 'unsupported-kind', json: true } }),
    )) as CommandFailure;

    expect(invalidRes.ok).toBe(false);
    expect(invalidRes.error.code).toBe(QUALITY_ERROR_CODES.INVALID_INPUT);
    expect(invalidRes.error.message).toContain('unsupported-kind');
  });
});
