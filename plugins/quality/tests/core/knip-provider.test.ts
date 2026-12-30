import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_QUALITY_POLICY, type QualityPolicy } from '../../src/contracts/index.js';
import { evaluateKnipProvider } from '../../src/core/knip-provider.js';
import { createExecutionEnv } from '../../src/core/runtime-io.js';
import {
  createTempQualityWorkspace,
  type TempQualityWorkspace,
} from '../helpers/real-git-env.js';

describe('core/knip-provider — disabled, manual/cold not-scanned, Knip v5 JSON parsing, and error handling', () => {
  const workspaces: TempQualityWorkspace[] = [];

  afterEach(async () => {
    while (workspaces.length > 0) {
      await workspaces.pop()!.cleanup();
    }
  });

  // case: S-475.2
  it('returns unavailable when knipMode=disabled or unconfigured, and not-scanned when cold in manual/cached mode', async () => {
    const disabledWs = await createTempQualityWorkspace({ config: { knipMode: 'disabled' } });
    workspaces.push(disabledWs);
    await disabledWs.writeRawFile('knip.json', '{}\n');
    const disabledRes = await evaluateKnipProvider(
      await createExecutionEnv(disabledWs.ctx),
      DEFAULT_QUALITY_POLICY,
    );
    expect(disabledRes.health).toMatchObject({ id: 'knip', available: false, status: 'unavailable' });
    expect(disabledRes.standards).toEqual([]);

    const unconfiguredWs = await createTempQualityWorkspace();
    workspaces.push(unconfiguredWs);
    const unconfiguredRes = await evaluateKnipProvider(
      await createExecutionEnv(unconfiguredWs.ctx),
      DEFAULT_QUALITY_POLICY,
    );
    expect(unconfiguredRes.health).toMatchObject({ available: false, status: 'unavailable' });

    let shellCalls = 0;
    const manualColdWs = await createTempQualityWorkspace({
      config: { knipMode: 'manual' },
      shellInterceptor: (cmd) => {
        if (cmd.includes('knip')) {
          shellCalls += 1;
        }
        return null;
      },
    });
    workspaces.push(manualColdWs);
    await manualColdWs.writeRawFile('package.json', JSON.stringify({ name: '@acme/app', knip: {} }));

    const coldRes = await evaluateKnipProvider(
      await createExecutionEnv(manualColdWs.ctx),
      DEFAULT_QUALITY_POLICY,
    );
    expect(shellCalls).toBe(0);
    expect(coldRes.health).toMatchObject({ available: true, status: 'not-scanned', activeCheckCount: 4 });
    expect(coldRes.standards).toHaveLength(4);
    expect(coldRes.standards.every((s) => s.status === 'not-scanned')).toBe(true);
  });

  // case: S-475.2
  it('executes cold Knip on runIfCold, parses Knip v5 files & issues into 4 standards, and reuses warm cache', async () => {
    let knipExecCount = 0;
    let corruptMode = false;
    const ws = await createTempQualityWorkspace({
      shellInterceptor: (cmd, args) => {
        if (!cmd.includes('knip')) {
          return null;
        }
        knipExecCount += 1;
        expect(args).toEqual(['--reporter', 'json']);
        if (corruptMode) {
          return { code: 2, stdout: '<<<INVALID_JSON>>>', stderr: 'crash', ok: false };
        }
        return {
          code: 1,
          stdout: JSON.stringify({
            files: ['src/orphan.ts'],
            issues: [
              {
                file: 'src/api.ts',
                exports: [{ name: 'deadFn', line: 14 }],
                types: ['DeadType'],
                dependencies: [{ name: 'left-pad' }],
                devDependencies: ['unused-dev'],
                unlisted: [{ name: 'chalk' }],
              },
            ],
          }),
          stderr: '',
          ok: false,
        };
      },
    });
    workspaces.push(ws);
    await ws.writeRawFile('knip.json', '{}\n');

    const policy: QualityPolicy = {
      ...DEFAULT_QUALITY_POLICY,
      ratchets: {
        'knip:unused-files': {
          granularity: 'scoped',
          initialTotal: 1,
          ceilingTotal: 1,
          lockedAt: '2026-12-29T00:00:00.000Z',
          entries: { 'src/orphan.ts': 1 },
        },
      },
    };

    const env = await createExecutionEnv(ws.ctx);
    const scanned = await evaluateKnipProvider(env, policy, 'sha-knip', { runIfCold: true });
    expect(knipExecCount).toBe(1);
    expect(scanned.health).toMatchObject({ available: true, status: 'ready', activeCheckCount: 4 });

    const byId = new Map(scanned.standards.map((s) => [s.id, s]));
    expect(byId.get('knip:unused-files')).toMatchObject({ status: 'under-ceiling', currentCount: 1 });
    expect(byId.get('knip:unused-exports')).toMatchObject({ status: 'breached', currentCount: 2 });
    expect(byId.get('knip:unused-dependencies')).toMatchObject({ status: 'breached', currentCount: 2 });
    expect(byId.get('knip:unlisted-dependencies')).toMatchObject({ status: 'breached', currentCount: 1 });

    // Warm cache returns ready findings even without runIfCold and without re-invoking knip
    const warm = await evaluateKnipProvider(env, policy, 'sha-knip');
    expect(knipExecCount).toBe(1);
    expect(warm.health.status).toBe('ready');

    corruptMode = true;
    const broken = await evaluateKnipProvider(env, policy, 'sha-knip', { forceRefresh: true });
    expect(broken.health.status).toBe('error');
    expect(broken.standards.every((s) => s.status === 'error')).toBe(true);
  });
});
