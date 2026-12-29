import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_QUALITY_POLICY,
  QUALITY_POLICY_PATH,
  type QualityPolicy,
} from '../../src/contracts/index.js';
import { serializeQualityPolicy } from '../../src/core/policy-store.js';
import { assembleQualityState } from '../../src/core/quality-assembler.js';
import { createExecutionEnv } from '../../src/core/runtime-io.js';
import {
  createTempQualityWorkspace,
  makeTsCodeLines,
  type TempQualityWorkspace,
} from '../helpers/real-git-env.js';

describe('core/quality-assembler — unified scanner, Git telemetry, architecture sources, and provider standards', () => {
  const workspaces: TempQualityWorkspace[] = [];

  afterEach(async () => {
    while (workspaces.length > 0) {
      await workspaces.pop()!.cleanup();
    }
  });

  // case: S-475.2
  it('assembles policy-zones architecture, builtin budget/zone standards, Git telemetry, and external bridges', async () => {
    const ws = await createTempQualityWorkspace({
      shellInterceptor: (cmd) => {
        if (cmd.includes('knip')) {
          return {
            code: 1,
            stdout: JSON.stringify({ files: ['packages/ui/src/unused.ts'], issues: [] }),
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
        prodFileLines: { warn: 20, error: 35 },
        testFileLines: { warn: 40, error: 60 },
        maxNestingWarn: 5,
      },
      zones: [
        { id: 'core', label: 'Core', globs: ['packages/core/**'], layer: 0, allowOnly: [] },
        { id: 'ui', label: 'UI', globs: ['packages/ui/**'], layer: 1, allowOnly: ['core'], forbidNodeBuiltins: true },
      ],
      externalRatchets: [
        { id: 'ext:legacy-ui', title: 'Legacy UI Exceptions', path: 'baselines/ui.json', adapter: 'array-field' },
      ],
    };

    await ws.writeRawFile(QUALITY_POLICY_PATH, serializeQualityPolicy(policy));
    await ws.writeRawFile('knip.json', '{}\n');
    await ws.writeRawFile('baselines/ui.json', JSON.stringify({ entries: ['packages/ui/src/old-btn.tsx'] }));
    await ws.writeRawFile('packages/core/package.json', JSON.stringify({ name: '@acme/core' }));
    await ws.writeRawFile('packages/core/src/index.ts', makeTsCodeLines(40));
    await ws.writeRawFile('packages/ui/package.json', JSON.stringify({ name: '@acme/ui' }));
    await ws.writeRawFile(
      'packages/ui/src/view.ts',
      'import * as fs from "node:fs";\nimport { line_0 } from "@acme/core";\nexport const v = [fs, line_0];\n',
    );
    await ws.writeRawFile('packages/ui/src/unused.ts', 'export const dead = 1;\n');
    ws.git(['add', '.']);
    ws.git(['commit', '-m', 'feat: seed workspace for assembler']);
    const headSha = ws.git(['rev-parse', 'HEAD']).trim();

    const env = await createExecutionEnv(ws.ctx);
    const state = await assembleQualityState(env, '30d', { runColdKnip: true });

    expect(state.policyFileExists).toBe(true);
    expect(state.meta).toMatchObject({
      isGitRepo: true,
      headSha,
      branch: 'main',
      window: '30d',
      isPolicyDirty: false,
      isWorkspaceWritable: true,
    });
    expect(state.architecture).toMatchObject({ source: 'policy-zones', configured: true });
    expect(state.architecture.breaches).toEqual([
      expect.objectContaining({ kind: 'runtime-boundary', file: 'packages/ui/src/view.ts', specifier: 'node:fs' }),
    ]);

    const providerStatuses = Object.fromEntries(state.providers.map((p) => [p.id, p.status]));
    expect(providerStatuses).toEqual({
      builtin: 'ready',
      'diff-guard': 'ready',
      devkit: 'unavailable',
      knip: 'ready',
      'external-ratchet': 'ready',
    });

    const stdById = new Map(state.standards.map((s) => [s.id, s]));
    expect(stdById.get('budgets:prod-file-error')).toMatchObject({ status: 'breached', currentCount: 1 });
    expect(stdById.get('arch:runtime-boundaries')).toMatchObject({ status: 'breached', currentCount: 1 });
    expect(stdById.get('ext:legacy-ui')).toMatchObject({ status: 'under-ceiling', currentCount: 1 });
    expect(stdById.get('knip:unused-files')).toMatchObject({ status: 'breached', currentCount: 1 });
    expect(state.findingsByStandardId.get('budgets:prod-file-error')?.[0]?.path).toBe('packages/core/src/index.ts');
  });

  // case: S-475.2
  it('falls back to inferred-dirs architecture when neither policy zones nor devkit graph are configured', async () => {
    const ws = await createTempQualityWorkspace({ initGit: false });
    workspaces.push(ws);
    await ws.writeRawFile('services/api/handler.ts', 'export const ok = true;\n');

    const state = await assembleQualityState(await createExecutionEnv(ws.ctx), '7d');
    expect(state.policyFileExists).toBe(false);
    expect(state.meta.isGitRepo).toBe(false);
    expect(state.architecture).toMatchObject({ source: 'inferred-dirs', configured: false });
    expect(state.architecture.zones.map((z) => z.id)).toEqual(['services']);
  });
});
