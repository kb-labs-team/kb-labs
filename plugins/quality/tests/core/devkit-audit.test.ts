import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_AUDIT_BASELINE_PATH,
  createExecutionEnv,
  getQualityAudit,
} from '../../src/core/index.js';
import {
  createTempQualityWorkspace,
  type TempQualityWorkspace,
} from '../helpers/real-git-env.js';

function makeAuditEnvelope(overrides?: {
  ok?: boolean;
  errorCode?: string;
  includeOnly?: Array<'dead-checks' | 'uncovered-surface' | 'zone-drift' | 'ci-semantics'>;
  findings?: Array<{
    id: string;
    detector: 'dead-checks' | 'uncovered-surface' | 'zone-drift' | 'ci-semantics';
    severity: 'error' | 'warning' | 'info';
    target: string;
    file?: string;
    line?: number;
    message: string;
    fix?: string;
    fingerprint: string;
    baselined: boolean;
  }>;
  staleBaselineEntries?: string[];
}) {
  const findings = overrides?.findings ?? [];
  const staleBaselineEntries = overrides?.staleBaselineEntries ?? [];
  const order =
    overrides?.includeOnly ??
    (['dead-checks', 'uncovered-surface', 'zone-drift', 'ci-semantics'] as const);
  const byDetector: Record<string, number> = {};
  const detectors = order.map((id) => {
    const items = findings.filter((f) => f.detector === id);
    let errors = 0;
    let warnings = 0;
    let info = 0;
    let baselined = 0;
    for (const f of items) {
      if (f.baselined) {
        baselined += 1;
        continue;
      }
      if (f.severity === 'error') errors += 1;
      else if (f.severity === 'warning') warnings += 1;
      else info += 1;
    }
    byDetector[id] = errors + warnings + info;
    const status = errors > 0 ? 'error' : warnings > 0 ? 'warning' : 'clean';
    return { id, status, errors, warnings, info, baselined, findings: items };
  });
  const errors = detectors.reduce((a, d) => a + d.errors, 0);
  const warnings = detectors.reduce((a, d) => a + d.warnings, 0);
  const info = detectors.reduce((a, d) => a + d.info, 0);
  const baselined = detectors.reduce((a, d) => a + d.baselined, 0);
  const data = {
    ok: overrides?.ok ?? errors === 0,
    strict: false,
    baselinePath: '',
    detectors,
    findings,
    staleBaselineEntries,
    summary: {
      total: errors + warnings + info,
      errors,
      warnings,
      info,
      baselined,
      staleBaseline: staleBaselineEntries.length,
      detectorsTotal: detectors.length,
      detectorsClean: detectors.filter((d) => d.status === 'clean').length,
      byDetector,
    },
  };
  if (data.ok) {
    return JSON.stringify({ ok: true, data });
  }
  return JSON.stringify({
    ok: false,
    error: {
      code: overrides?.errorCode ?? 'KB_DEVKIT_AUDIT_FAILED',
      message: 'Audit found issues',
    },
    data,
  });
}

describe('S-475.8 — core getQualityAudit pass-through wrapper', () => {
  const workspaces: TempQualityWorkspace[] = [];

  afterEach(async () => {
    while (workspaces.length > 0) {
      await workspaces.pop()!.cleanup();
    }
  });

  // case: S-475.8
  it('fails closed with ok: false when devkit.yaml is missing', async () => {
    const ws = await createTempQualityWorkspace();
    workspaces.push(ws);

    const env = await createExecutionEnv(ws.ctx);
    const res = await getQualityAudit(env);
    expect(res.status).toBe('unavailable');
    expect(res.available).toBe(false);
    expect(res.ok).toBe(false);
    expect(res.cached).toBe(false);
    expect(res.detectors).toEqual([]);
  });

  // case: S-475.8
  it('unwraps KB_DEVKIT_AUDIT_FAILED exit 1 JSON, hides baselined by default while preserving counts, and supports includeBaselined', async () => {
    let auditCalls = 0;
    const sampleFindings = [
      {
        id: 'AUDIT_DEAD_CHECK',
        detector: 'dead-checks' as const,
        severity: 'warning' as const,
        target: 'devkit.yaml',
        file: 'devkit.yaml',
        line: 100,
        message: 'Check never runs.',
        fix: 'Remove unused check.',
        fingerprint: 'sha256:111',
        baselined: false,
      },
      {
        id: 'AUDIT_ZONE_DRIFT',
        detector: 'zone-drift' as const,
        severity: 'error' as const,
        target: 'plugins/foo',
        file: 'devkit.yaml',
        line: 220,
        message: 'Zone mismatch.',
        fix: 'Update zone rule.',
        fingerprint: 'sha256:222',
        baselined: false,
      },
      {
        id: 'AUDIT_CI_BASELINED',
        detector: 'ci-semantics' as const,
        severity: 'error' as const,
        target: '.github/workflows/ci.yml',
        file: '.github/workflows/ci.yml',
        line: 15,
        message: 'Legacy suppressed warning.',
        fingerprint: 'sha256:333',
        baselined: true,
      },
    ];

    const ws = await createTempQualityWorkspace({
      shellInterceptor: (cmd, args) => {
        if ((cmd === 'kb-devkit' || cmd === './tools/kb-devkit/kb-devkit') && args[0] === 'audit') {
          auditCalls += 1;
          return {
            ok: false,
            code: 1,
            stdout: makeAuditEnvelope({
              ok: false,
              findings: sampleFindings,
              staleBaselineEntries: ['sha256:stale-1'],
            }),
            stderr: '',
          };
        }
        return null;
      },
    });
    workspaces.push(ws);
    await ws.writeRawFile('devkit.yaml', 'schemaVersion: 2\nworkspace:\n  categories: {}\npresets: {}\n');
    ws.git(['add', 'devkit.yaml']);
    ws.git(['commit', '-m', 'chore: add devkit.yaml']);

    const env = await createExecutionEnv(ws.ctx);
    const first = await getQualityAudit(env);
    expect(first.status).toBe('ready');
    expect(first.cached).toBe(false);
    expect(first.ok).toBe(false);
    // Default hides baselined findings from lists while preserving counts.
    expect(first.findings.map((f) => f.id)).toEqual(['AUDIT_DEAD_CHECK', 'AUDIT_ZONE_DRIFT']);
    expect(first.summary).toMatchObject({
      total: 2,
      errors: 1,
      warnings: 1,
      info: 0,
      baselined: 1,
      staleBaseline: 1,
      detectorsTotal: 4,
      detectorsClean: 2,
    });
    expect(auditCalls).toBe(1);

    const withBaselined = await getQualityAudit(env, { includeBaselined: true });
    expect(withBaselined.cached).toBe(true);
    expect(auditCalls).toBe(1);
    expect(withBaselined.findings.map((f) => f.id)).toEqual([
      'AUDIT_DEAD_CHECK',
      'AUDIT_ZONE_DRIFT',
      'AUDIT_CI_BASELINED',
    ]);
    expect(withBaselined.summary.baselined).toBe(1);

    const filtered = await getQualityAudit(env, {
      only: ['zone-drift', 'dead-checks'],
      severity: 'warning',
    });
    expect(filtered.cached).toBe(true);
    expect(auditCalls).toBe(1);
    expect(filtered.ok).toBe(true);
    expect(filtered.detectors.map((d) => d.id)).toEqual(['dead-checks', 'zone-drift']);
    expect(filtered.summary).toMatchObject({
      total: 1,
      errors: 0,
      warnings: 1,
      baselined: 0,
      detectorsTotal: 2,
      detectorsClean: 1,
    });

    const strictWarn = await getQualityAudit(env, {
      only: ['dead-checks'],
      severity: 'warning',
      strict: true,
    });
    expect(strictWarn.cached).toBe(true);
    expect(strictWarn.ok).toBe(false);
    expect(strictWarn.strict).toBe(true);

    const refreshed = await getQualityAudit(env, { forceRefresh: true });
    expect(refreshed.cached).toBe(false);
    expect(auditCalls).toBe(2);
  });

  // case: S-475.8
  it('never fabricates missing detectors as clean and rejects malformed payloads', async () => {
    const wsPartial = await createTempQualityWorkspace({
      shellInterceptor: (cmd, args) => {
        if (cmd === 'kb-devkit' && args[0] === 'audit') {
          return {
            ok: true,
            code: 0,
            stdout: makeAuditEnvelope({ includeOnly: ['dead-checks'] }),
            stderr: '',
          };
        }
        return null;
      },
    });
    workspaces.push(wsPartial);
    await wsPartial.writeRawFile('devkit.yaml', 'schemaVersion: 2\n');
    const partialRes = await getQualityAudit(await createExecutionEnv(wsPartial.ctx));
    expect(partialRes.status).toBe('ready');
    expect(partialRes.detectors.map((d) => d.id)).toEqual(['dead-checks']);
    expect(partialRes.summary.detectorsTotal).toBe(1);

    const missingRequested = await getQualityAudit(await createExecutionEnv(wsPartial.ctx), {
      only: ['ci-semantics'],
      strict: true,
    });
    expect(missingRequested.status).toBe('error');
    expect(missingRequested.available).toBe(true);
    expect(missingRequested.ok).toBe(false);
    expect(missingRequested.reason).toContain('ci-semantics');

    const wsMalformed = await createTempQualityWorkspace({
      shellInterceptor: (cmd, args) => {
        if (cmd === 'kb-devkit' && args[0] === 'audit') {
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                ok: true,
                findings: [{ id: 'AUDIT_ZONE_DRIFT', detector: 'zone-drift' }],
                detectors: [],
              },
            }),
            stderr: '',
          };
        }
        return null;
      },
    });
    workspaces.push(wsMalformed);
    await wsMalformed.writeRawFile('devkit.yaml', 'schemaVersion: 2\n');
    const badRes = await getQualityAudit(await createExecutionEnv(wsMalformed.ctx));
    expect(badRes.status).toBe('error');
    expect(badRes.ok).toBe(false);
  });

  // case: S-475.8
  it('invalidates cache when baseline file content changes and never passes --no-baseline by default', async () => {
    const seenArgs: string[][] = [];
    const ws = await createTempQualityWorkspace({
      shellInterceptor: (cmd, args) => {
        if (cmd === 'kb-devkit' && args[0] === 'audit') {
          seenArgs.push([...args]);
          return { ok: true, code: 0, stdout: makeAuditEnvelope(), stderr: '' };
        }
        return null;
      },
    });
    workspaces.push(ws);
    await ws.writeRawFile('devkit.yaml', 'schemaVersion: 2\n');
    await ws.writeRawFile(DEFAULT_AUDIT_BASELINE_PATH, JSON.stringify({ entries: ['a'] }));
    const env = await createExecutionEnv(ws.ctx);

    const r1 = await getQualityAudit(env);
    expect(r1.cached).toBe(false);
    expect(seenArgs[0]).toEqual(['audit', '--json']);

    const r2 = await getQualityAudit(env);
    expect(r2.cached).toBe(true);
    expect(seenArgs).toHaveLength(1);

    await ws.writeRawFile(DEFAULT_AUDIT_BASELINE_PATH, JSON.stringify({ entries: ['a', 'b'] }));
    const r3 = await getQualityAudit(env);
    expect(r3.cached).toBe(false);
    expect(seenArgs).toHaveLength(2);

    await getQualityAudit(env, { noBaseline: true, strict: true });
    expect(seenArgs[2]).toEqual(['audit', '--no-baseline', '--strict', '--json']);
  });

  // case: S-475.8
  it('returns ok: false unavailable for missing/older kb-devkit and error for non-JSON output', async () => {
    const wsMissing = await createTempQualityWorkspace({
      shellInterceptor: (cmd, args) => {
        if (cmd === 'kb-devkit' && args[0] === 'audit') {
          return { ok: false, code: 127, stdout: '', stderr: 'kb-devkit: command not found' };
        }
        return null;
      },
    });
    workspaces.push(wsMissing);
    await wsMissing.writeRawFile('devkit.yaml', 'schemaVersion: 2\n');
    const resMissing = await getQualityAudit(await createExecutionEnv(wsMissing.ctx));
    expect(resMissing.status).toBe('unavailable');
    expect(resMissing.available).toBe(false);
    expect(resMissing.ok).toBe(false);

    const wsOld = await createTempQualityWorkspace({
      shellInterceptor: (cmd, args) => {
        if (cmd === 'kb-devkit' && args[0] === 'audit') {
          return { ok: false, code: 2, stdout: '', stderr: 'unknown command "audit" for "kb-devkit"' };
        }
        return null;
      },
    });
    workspaces.push(wsOld);
    await wsOld.writeRawFile('devkit.yaml', 'schemaVersion: 2\n');
    const resOld = await getQualityAudit(await createExecutionEnv(wsOld.ctx));
    expect(resOld.status).toBe('unavailable');
    expect(resOld.ok).toBe(false);

    const wsBad = await createTempQualityWorkspace({
      shellInterceptor: (cmd, args) => {
        if (cmd === 'kb-devkit' && args[0] === 'audit') {
          return { ok: false, code: 1, stdout: 'not valid json', stderr: 'boom' };
        }
        return null;
      },
    });
    workspaces.push(wsBad);
    await wsBad.writeRawFile('devkit.yaml', 'schemaVersion: 2\n');
    const resBad = await getQualityAudit(await createExecutionEnv(wsBad.ctx));
    expect(resBad.status).toBe('error');
    expect(resBad.ok).toBe(false);
    expect(resBad.reason).toContain('boom');
  });

  // case: S-475.8
  it('passes --baseline safely without polluting default cache and rejects invalid only/severity', async () => {
    const seenArgs: string[][] = [];
    const ws = await createTempQualityWorkspace({
      shellInterceptor: (cmd, args) => {
        if (cmd === 'kb-devkit' && args[0] === 'audit') {
          seenArgs.push([...args]);
          return { ok: true, code: 0, stdout: makeAuditEnvelope(), stderr: '' };
        }
        return null;
      },
    });
    workspaces.push(ws);
    await ws.writeRawFile('devkit.yaml', 'schemaVersion: 2\n');
    const env = await createExecutionEnv(ws.ctx);

    await getQualityAudit(env, { baseline: '.kb/audit-baseline.json', strict: true });
    expect(seenArgs[0]).toEqual(['audit', '--baseline', '.kb/audit-baseline.json', '--strict', '--json']);

    await getQualityAudit(env);
    expect(seenArgs[1]).toEqual(['audit', '--json']);

    await expect(getQualityAudit(env, { only: ['nonexistent-detector'] })).rejects.toMatchObject({
      code: 'KB_RUNTIME_INPUT_INVALID',
    });
    await expect(getQualityAudit(env, { severity: 'critical' as 'error' })).rejects.toMatchObject({
      code: 'KB_RUNTIME_INPUT_INVALID',
    });
  });
});
