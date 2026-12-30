import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CommandFailure } from '@kb-labs/sdk';
import { mockCLIInput } from '@kb-labs/sdk/testing';
import auditShowCommand from '../../src/cli/commands/audit-show.js';
import { QUALITY_ERROR_CODES, type AuditResponse } from '../../src/contracts/index.js';
import {
  createTempQualityWorkspace,
  type TempQualityWorkspace,
} from '../helpers/real-git-env.js';

function makeWarningAuditStdout() {
  return JSON.stringify({
    ok: true,
    data: {
      ok: true,
      strict: false,
      baselinePath: '',
      detectors: [
        {
          id: 'dead-checks',
          status: 'warning',
          errors: 0,
          warnings: 1,
          info: 0,
          baselined: 0,
          findings: [
            {
              id: 'AUDIT_DEAD_CHECK',
              detector: 'dead-checks',
              severity: 'warning',
              target: 'devkit.yaml',
              file: 'devkit.yaml',
              line: 12,
              message: 'Unused check entry.',
              fix: 'Remove dead check.',
              fingerprint: 'sha256:warn1',
              baselined: false,
            },
          ],
        },
        { id: 'uncovered-surface', status: 'clean', errors: 0, warnings: 0, info: 0, baselined: 0, findings: [] },
        { id: 'zone-drift', status: 'clean', errors: 0, warnings: 0, info: 0, baselined: 0, findings: [] },
        { id: 'ci-semantics', status: 'clean', errors: 0, warnings: 0, info: 0, baselined: 0, findings: [] },
      ],
      findings: [
        {
          id: 'AUDIT_DEAD_CHECK',
          detector: 'dead-checks',
          severity: 'warning',
          target: 'devkit.yaml',
          file: 'devkit.yaml',
          line: 12,
          message: 'Unused check entry.',
          fix: 'Remove dead check.',
          fingerprint: 'sha256:warn1',
          baselined: false,
        },
      ],
      staleBaselineEntries: [],
      summary: {
        total: 1,
        errors: 0,
        warnings: 1,
        info: 0,
        baselined: 0,
        staleBaseline: 0,
        detectorsTotal: 4,
        detectorsClean: 3,
        byDetector: {
          'dead-checks': 1,
          'uncovered-surface': 0,
          'zone-drift': 0,
          'ci-semantics': 0,
        },
      },
    },
  });
}

describe('S-475.8 — CLI `kb quality audit show`', () => {
  const workspaces: TempQualityWorkspace[] = [];

  afterEach(async () => {
    while (workspaces.length > 0) {
      await workspaces.pop()!.cleanup();
    }
  });

  // case: S-475.8
  it('separates `--json` from human `ctx.ui.sideBox` and fails with QUALITY_GATE_FAILED under `--strict` on warnings', async () => {
    const ws = await createTempQualityWorkspace({
      shellInterceptor: (cmd, args) => {
        if (cmd === 'kb-devkit' && args[0] === 'audit') {
          return { ok: true, code: 0, stdout: makeWarningAuditStdout(), stderr: '' };
        }
        return null;
      },
    });
    workspaces.push(ws);
    await ws.writeRawFile('devkit.yaml', 'schemaVersion: 2\n');

    const jsonRes = (await auditShowCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { json: true } }),
    )) as AuditResponse;
    expect(jsonRes.status).toBe('ready');
    expect(jsonRes.ok).toBe(true);
    expect(jsonRes.summary.warnings).toBe(1);
    expect(ws.cliCtx.ui.sideBox).not.toHaveBeenCalled();

    const humanRes = (await auditShowCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { only: 'dead-checks' } }),
    )) as AuditResponse;
    expect(humanRes.detectors).toHaveLength(1);
    expect(vi.mocked(ws.cliCtx.ui.sideBox)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ws.cliCtx.ui.sideBox).mock.calls[0]?.[0]).toMatchObject({
      title: 'Quality Audit',
    });

    const strictFail = (await auditShowCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { strict: true, json: true } }),
    )) as CommandFailure;
    expect(strictFail.ok).toBe(false);
    expect(strictFail.error.code).toBe(QUALITY_ERROR_CODES.GATE_FAILED);
    expect(strictFail.error.diagnostics).toHaveLength(1);
    expect(strictFail.error.diagnostics?.[0]).toMatchObject({
      code: 'AUDIT_DEAD_CHECK',
      severity: 'warning',
      path: 'devkit.yaml',
      line: 12,
    });
  });

  // case: S-475.8
  it('fails closed under `--strict` when audit is unavailable or errors', async () => {
    const wsUnavail = await createTempQualityWorkspace();
    workspaces.push(wsUnavail);
    const failUnavail = (await auditShowCommand.execute(
      wsUnavail.cliCtx,
      mockCLIInput({ flags: { strict: true, json: true } }),
    )) as CommandFailure;
    expect(failUnavail.ok).toBe(false);
    expect(failUnavail.error.code).toBe(QUALITY_ERROR_CODES.PROVIDER_UNAVAILABLE);

    const wsErr = await createTempQualityWorkspace({
      shellInterceptor: (cmd, args) => {
        if (cmd === 'kb-devkit' && args[0] === 'audit') {
          return { ok: false, code: 1, stdout: 'corrupt', stderr: 'crash' };
        }
        return null;
      },
    });
    workspaces.push(wsErr);
    await wsErr.writeRawFile('devkit.yaml', 'schemaVersion: 2\n');
    const failErr = (await auditShowCommand.execute(
      wsErr.cliCtx,
      mockCLIInput({ flags: { strict: true, json: true } }),
    )) as CommandFailure;
    expect(failErr.ok).toBe(false);
    expect(failErr.error.code).toBe(QUALITY_ERROR_CODES.GATE_FAILED);

    const wsPartial = await createTempQualityWorkspace({
      shellInterceptor: (cmd, args) => {
        if (cmd === 'kb-devkit' && args[0] === 'audit') {
          const parsed = JSON.parse(makeWarningAuditStdout()) as { data: { detectors: Array<{ id: string }> } };
          parsed.data.detectors = parsed.data.detectors.filter((d) => d.id === 'dead-checks');
          return { ok: true, code: 0, stdout: JSON.stringify(parsed), stderr: '' };
        }
        return null;
      },
    });
    workspaces.push(wsPartial);
    await wsPartial.writeRawFile('devkit.yaml', 'schemaVersion: 2\n');
    const failMissingDetector = (await auditShowCommand.execute(
      wsPartial.cliCtx,
      mockCLIInput({ flags: { only: 'ci-semantics', strict: true, json: true } }),
    )) as CommandFailure;
    expect(failMissingDetector.ok).toBe(false);
    expect(failMissingDetector.error.code).toBe(QUALITY_ERROR_CODES.GATE_FAILED);
  });

  // case: S-475.8
  it('rejects invalid `--only` or `--severity` with KB_RUNTIME_INPUT_INVALID', async () => {
    const ws = await createTempQualityWorkspace();
    workspaces.push(ws);

    const badOnly = (await auditShowCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { only: 'bogus', json: true } }),
    )) as CommandFailure;
    expect(badOnly.ok).toBe(false);
    expect(badOnly.error.code).toBe(QUALITY_ERROR_CODES.INVALID_INPUT);

    const badSeverity = (await auditShowCommand.execute(
      ws.cliCtx,
      mockCLIInput({ flags: { severity: 'fatal', json: true } }),
    )) as CommandFailure;
    expect(badSeverity.ok).toBe(false);
    expect(badSeverity.error.code).toBe(QUALITY_ERROR_CODES.INVALID_INPUT);
  });
});
