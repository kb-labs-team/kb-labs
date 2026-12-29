import { afterEach, describe, expect, it } from 'vitest';
import { createTestContext } from '@kb-labs/sdk/testing';
import {
  DEFAULT_QUALITY_POLICY,
  QUALITY_POLICY_PATH,
  type QualityPolicy,
} from '../../src/contracts/index.js';
import { serializeQualityPolicy } from '../../src/core/index.js';
import architectureHandler from '../../src/rest/handlers/architecture-handler.js';
import {
  createTempQualityWorkspace,
  type TempQualityWorkspace,
} from '../helpers/real-git-env.js';

describe('S-475.2 & S-475.7 — REST `GET /v1/plugins/quality/architecture`', () => {
  const workspaces: TempQualityWorkspace[] = [];
  const cleanups: Array<() => void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      cleanups.pop()!();
    }
    while (workspaces.length > 0) {
      await workspaces.pop()!.cleanup();
    }
  });

  // case: S-475.2
  it('computes topological layer zones, allowed/under-ceiling/breached outbound edges, and sibling/runtime breaches', async () => {
    const ws = await createTempQualityWorkspace({ role: 'viewer' });
    workspaces.push(ws);

    const policy: QualityPolicy = {
      ...DEFAULT_QUALITY_POLICY,
      zones: [
        { id: 'core', label: 'Core', globs: ['src/core/**'], layer: 0, allowOnly: [] },
        {
          id: 'features',
          label: 'Features',
          globs: ['src/features/**'],
          layer: 1,
          allowOnly: ['core'],
          isolateSiblings: true,
          forbidNodeBuiltins: true,
        },
        { id: 'ui', label: 'UI', globs: ['src/ui/**'], layer: 2, allowOnly: ['core', 'features'] },
      ],
      ratchets: {
        'arch:zone-boundaries': {
          granularity: 'scoped',
          initialTotal: 1,
          ceilingTotal: 1,
          lockedAt: '2026-12-29T00:00:00.000Z',
          entries: { 'src/core/legacy-bridge.ts': 1 },
        },
      },
    };

    await ws.writeRawFile(QUALITY_POLICY_PATH, serializeQualityPolicy(policy));
    await ws.writeRawFile('src/core/types.ts', 'export const CORE = 1;\n');
    await ws.writeRawFile('src/core/legacy-bridge.ts', 'import { BTN } from "../ui/button.js";\nexport const L = BTN;\n');
    await ws.writeRawFile('src/core/bad-import.ts', 'import { BTN } from "../ui/button.js";\nexport const B = BTN;\n');
    await ws.writeRawFile('src/features/beta/index.ts', 'import { CORE } from "../../core/types.js";\nexport const BETA = CORE;\n');
    await ws.writeRawFile(
      'src/features/alpha/index.ts',
      'import * as fs from "node:fs";\nimport { BETA } from "../beta/index.js";\nexport const ALPHA = Boolean(fs) && BETA;\n',
    );
    await ws.writeRawFile('src/ui/button.ts', 'import { CORE } from "../core/types.js";\nexport const BTN = CORE;\n');
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: seed architecture topology']);

    const res = await architectureHandler.execute(ws.ctx, {});

    expect(res.configured).toBe(true);
    expect(res.source).toBe('policy-zones');
    expect(res.zones.map((z) => ({ id: z.id, layer: z.layer }))).toEqual([
      { id: 'core', layer: 0 },
      { id: 'features', layer: 1 },
      { id: 'ui', layer: 2 },
    ]);

    const coreZone = res.zones.find((z) => z.id === 'core');
    expect(coreZone?.outboundEdges).toEqual([
      expect.objectContaining({
        targetZoneId: 'ui',
        legality: 'breached',
        violationCount: 1,
        ceilingCount: 1,
      }),
    ]);

    const featuresZone = res.zones.find((z) => z.id === 'features');
    expect(featuresZone?.siblingBreachCount).toBe(1);
    expect(res.breaches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'zone-boundary', file: 'src/core/legacy-bridge.ts', status: 'under-ceiling' }),
        expect.objectContaining({ kind: 'zone-boundary', file: 'src/core/bad-import.ts', status: 'breached' }),
        expect.objectContaining({ kind: 'sibling-isolation', file: 'src/features/alpha/index.ts', status: 'breached' }),
        expect.objectContaining({ kind: 'runtime-boundary', file: 'src/features/alpha/index.ts', status: 'breached' }),
      ]),
    );
    expect((await ws.ctx.platform.activity!.snapshot({ view: 'history' })).records).toHaveLength(0);
  });

  // case: S-475.7
  it('rejects unauthenticated callers lacking `plugin:@kb-labs/quality:access` with `403 KB_AUTH_FORBIDDEN`', async () => {
    const ws = await createTempQualityWorkspace();
    workspaces.push(ws);

    const noAccess = createTestContext({
      pluginId: '@kb-labs/quality',
      host: 'rest',
      cwd: ws.dir,
      caller: { authenticated: false, principalId: 'anon', principalType: 'user', permissions: [] },
    });
    cleanups.push(noAccess.cleanup);

    await expect(architectureHandler.execute(noAccess.ctx, {})).rejects.toMatchObject({
      code: 'KB_AUTH_FORBIDDEN',
      statusCode: 403,
    });
  });
});
