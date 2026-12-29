import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_QUALITY_POLICY,
  QUALITY_ERROR_CODES,
  QUALITY_POLICY_PATH,
  type QualityPolicy,
} from '../../src/contracts/index.js';
import {
  createExecutionEnv,
  getQualityBrief,
  serializeQualityPolicy,
} from '../../src/core/index.js';
import {
  createTempQualityWorkspace,
  makeTsCodeLines,
  type TempQualityWorkspace,
} from '../helpers/real-git-env.js';

describe('core/brief-service — targeted paths, package brief, planned non-existent files, and hotspot directives', () => {
  const workspaces: TempQualityWorkspace[] = [];

  afterEach(async () => {
    while (workspaces.length > 0) {
      await workspaces.pop()!.cleanup();
    }
  });

  // case: S-475.3
  it('computes budget headroom, ceiling status, zone rules, and planned-file directives for targeted paths', async () => {
    const ws = await createTempQualityWorkspace();
    workspaces.push(ws);

    const policy: QualityPolicy = {
      ...DEFAULT_QUALITY_POLICY,
      budgets: {
        prodFileLines: { warn: 30, error: 50 },
        testFileLines: { warn: 60, error: 90 },
        maxNestingWarn: 5,
      },
      zones: [
        { id: 'core', label: 'Core', globs: ['packages/core/**'], layer: 0, allowOnly: [] },
        {
          id: 'features',
          label: 'Features',
          globs: ['packages/features/**'],
          layer: 1,
          allowOnly: ['core'],
          forbid: ['legacy/**'],
          isolateSiblings: true,
          forbidNodeBuiltins: true,
        },
      ],
      ratchets: {
        'budgets:prod-file-error': {
          granularity: 'scoped',
          initialTotal: 1,
          ceilingTotal: 1,
          lockedAt: '2026-12-29T00:00:00.000Z',
          entries: { 'packages/features/src/ceiling-hot.ts': 1 },
        },
      },
    };

    await ws.writeRawFile(QUALITY_POLICY_PATH, serializeQualityPolicy(policy));
    await ws.writeRawFile('packages/features/package.json', JSON.stringify({ name: '@acme/features' }));
    await ws.writeRawFile('packages/features/src/ceiling-hot.ts', makeTsCodeLines(60));
    await ws.writeRawFile('packages/features/src/unratcheted-over.ts', makeTsCodeLines(55));
    await ws.writeRawFile('packages/features/src/approaching.ts', makeTsCodeLines(35));
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: seed feature modules for brief service']);

    const env = await createExecutionEnv(ws.ctx);
    const brief = await getQualityBrief(env, {
      paths: [
        'packages/features/src/ceiling-hot.ts',
        'packages/features/src/unratcheted-over.ts',
        'packages/features/src/approaching.ts',
        'packages/features/src/planned-helper.ts',
      ],
    });

    expect(brief.policyPath).toBe(QUALITY_POLICY_PATH);
    expect(brief.targets).toHaveLength(4);

    expect(brief.targets[0]).toMatchObject({
      path: 'packages/features/src/ceiling-hot.ts',
      exists: true,
      packageName: '@acme/features',
      zoneId: 'features',
      codeLines: 60,
      remainingToWarn: -30,
      remainingToError: -10,
      isHotspot: true,
      underCeiling: true,
      allowedImports: ['core'],
      forbiddenImports: ['legacy/**'],
      isolateSiblings: true,
      forbidNodeBuiltins: true,
    });
    expect(brief.targets[0]!.directive).toContain('OVERSIZED UNDER DEBT CEILING');

    expect(brief.targets[1]!.underCeiling).toBe(false);
    expect(brief.targets[1]!.directive).toContain('OVER ERROR BUDGET');

    expect(brief.targets[2]!.directive).toContain('APPROACHING BUDGET');

    expect(brief.targets[3]).toMatchObject({
      path: 'packages/features/src/planned-helper.ts',
      exists: false,
      role: 'prod',
      zoneId: 'features',
      packageName: '@acme/features',
      codeLines: 0,
      remainingToWarn: 30,
      remainingToError: 50,
    });
    expect(brief.targets[3]!.directive).toContain('New prod file in zone "Features"');
  });

  // case: S-475.3
  it('filters targets by packageName, defaults to top hotspots, and rejects unknown packages cleanly', async () => {
    const ws = await createTempQualityWorkspace();
    workspaces.push(ws);

    await ws.writeRawFile('packages/alpha/package.json', JSON.stringify({ name: '@acme/alpha' }));
    await ws.writeRawFile('packages/alpha/src/a.ts', makeTsCodeLines(25));
    await ws.writeRawFile('packages/beta/package.json', JSON.stringify({ name: '@acme/beta' }));
    await ws.writeRawFile('packages/beta/src/b.ts', makeTsCodeLines(10));
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: two packages']);

    const env = await createExecutionEnv(ws.ctx);
    const pkgBrief = await getQualityBrief(env, { packageName: '@acme/alpha' });
    expect(pkgBrief.targets.map((t) => t.path)).toEqual(['packages/alpha/src/a.ts']);

    const defaultBrief = await getQualityBrief(env);
    expect(defaultBrief.targets.map((t) => t.path)).toEqual([
      'packages/alpha/src/a.ts',
      'packages/beta/src/b.ts',
    ]);

    await expect(getQualityBrief(env, { packageName: '@acme/missing' })).rejects.toMatchObject({
      code: QUALITY_ERROR_CODES.INVALID_INPUT,
    });
  });
});
