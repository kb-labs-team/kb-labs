import { afterEach, describe, expect, it } from 'vitest';
import { createTestContext } from '@kb-labs/sdk/testing';
import auditHandler from '../../src/rest/handlers/audit-handler.js';
import {
  createTempQualityWorkspace,
  type TempQualityWorkspace,
} from '../helpers/real-git-env.js';

describe('S-475.8 — REST `GET /v1/plugins/quality/audit`', () => {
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

  // case: S-475.8
  it('filters baselined by default, supports includeBaselined=true and refresh=true, and ignores baseline query param', async () => {
    const seenArgs: string[][] = [];
    const ws = await createTempQualityWorkspace({
      role: 'viewer',
      shellInterceptor: (cmd, args) => {
        if (cmd === 'kb-devkit' && args[0] === 'audit') {
          seenArgs.push([...args]);
          return {
            ok: false,
            code: 1,
            stdout: JSON.stringify({
              ok: false,
              error: { code: 'KB_DEVKIT_AUDIT_FAILED', message: 'Issues found' },
              data: {
                ok: false,
                strict: false,
                baselinePath: '',
                detectors: [
                  { id: 'dead-checks', status: 'clean', errors: 0, warnings: 0, info: 0, baselined: 0, findings: [] },
                  { id: 'uncovered-surface', status: 'clean', errors: 0, warnings: 0, info: 0, baselined: 0, findings: [] },
                  {
                    id: 'zone-drift',
                    status: 'error',
                    errors: 1,
                    warnings: 0,
                    info: 0,
                    baselined: 1,
                    findings: [
                      {
                        id: 'AUDIT_STALE_CI_ZONE_PATH',
                        detector: 'zone-drift',
                        severity: 'error',
                        target: 'devkit.yaml',
                        file: 'devkit.yaml',
                        line: 42,
                        message: 'Drift found.',
                        fingerprint: 'sha256:aaa',
                        baselined: false,
                      },
                      {
                        id: 'AUDIT_STUB_ONLY_DIR',
                        detector: 'zone-drift',
                        severity: 'warning',
                        target: 'packages/old',
                        message: 'Legacy stub.',
                        fingerprint: 'sha256:bbb',
                        baselined: true,
                      },
                    ],
                  },
                  { id: 'ci-semantics', status: 'clean', errors: 0, warnings: 0, info: 0, baselined: 0, findings: [] },
                ],
                findings: [],
                staleBaselineEntries: [],
                summary: {
                  total: 1,
                  errors: 1,
                  warnings: 0,
                  info: 0,
                  baselined: 1,
                  staleBaseline: 0,
                  detectorsTotal: 4,
                  detectorsClean: 3,
                  byDetector: {
                    'dead-checks': 0,
                    'uncovered-surface': 0,
                    'zone-drift': 1,
                    'ci-semantics': 0,
                  },
                },
              },
            }),
            stderr: '',
          };
        }
        return null;
      },
    });
    workspaces.push(ws);
    await ws.writeRawFile('devkit.yaml', 'schemaVersion: 2\n');

    // Security: baseline query param must NEVER be forwarded to kb-devkit CLI.
    const first = await auditHandler.execute(ws.ctx, {
      query: {
        only: 'zone-drift',
        severity: 'error',
        baseline: '/etc/passwd',
      } as Record<string, string>,
    });
    expect(seenArgs[0]).toEqual(['audit', '--json']);
    expect(first.status).toBe('ready');
    expect(first.cached).toBe(false);
    expect(first.detectors.map((d) => d.id)).toEqual(['zone-drift']);
    expect(first.findings).toHaveLength(1);

    const second = await auditHandler.execute(ws.ctx, { query: {} });
    expect(second.cached).toBe(true);
    expect(second.findings.map((f) => f.id)).toEqual(['AUDIT_STALE_CI_ZONE_PATH']);
    expect(second.summary.baselined).toBe(1);
    expect(seenArgs).toHaveLength(1);

    const withBaselined = await auditHandler.execute(ws.ctx, {
      query: { includeBaselined: 'true' },
    });
    expect(withBaselined.cached).toBe(true);
    expect(withBaselined.findings).toHaveLength(2);
    expect(seenArgs).toHaveLength(1);

    const refreshed = await auditHandler.execute(ws.ctx, { query: { refresh: 'true' } });
    expect(refreshed.cached).toBe(false);
    expect(seenArgs).toHaveLength(2);
  });

  // case: S-475.8
  it('rejects callers without `plugin:@kb-labs/quality:access` with `403 KB_AUTH_FORBIDDEN`', async () => {
    const ws = await createTempQualityWorkspace();
    workspaces.push(ws);

    const noAccess = createTestContext({
      pluginId: '@kb-labs/quality',
      host: 'rest',
      cwd: ws.dir,
      caller: { authenticated: false, principalId: 'anon', principalType: 'user', permissions: [] },
    });
    cleanups.push(noAccess.cleanup);

    await expect(auditHandler.execute(noAccess.ctx, { query: {} })).rejects.toMatchObject({
      code: 'KB_AUTH_FORBIDDEN',
      statusCode: 403,
    });
  });
});
