import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import type { CheckResult } from '../../src/core/types';
import { errorCatalog, getCatalogEntry, isErrorCode } from '@kb-labs/sdk/errors';
import {
  classifyFailure,
  buildReleaseRunReport,
  renderRunReportMarkdown,
  renderFailureLines,
  redact,
  createReleaseError,
} from '../../src/core/run-report/index';

// Real-looking failures, modelled on scripts/gates/check-pack-install.sh output
// and on the GovernedProcessError shape produced by checks.ts.
const TIMEOUT_PARTIAL: CheckResult['details'] = {
  packagePath: '/repo/core/core-runtime',
  error: 'Process terminated: timeout',
  stdout: 'Packing @kb-labs/core-runtime...\nExtracting kb-labs-core-runtime-2.121.0.tgz...\n  OK: dist/index.js\nInstalling packed artifact into a clean consumer...\n',
};
const REGISTRY_DOWN: CheckResult['details'] = {
  packagePath: '/repo/sdk/sdk',
  exitCode: 1,
  error: 'exit code 1',
  stdout: 'Packing @kb-labs/sdk...\nChecking staging registry at http://localhost:4873...\n',
  stderr:
    '\nERROR: local staging registry unreachable at http://localhost:4873\n' +
    "  pack-install needs the release plan's packages staged there first.\n" +
    '  Run: ./tools/kb-dev/kb-dev ensure verdaccio --config .kb/devservices.verdaccio.yaml --net-offset 0\n',
};
const WORKSPACE_PROTOCOL: CheckResult['details'] = {
  packagePath: '/repo/plugins/release/src/core',
  exitCode: 1,
  error: 'exit code 1',
  stderr:
    'ERROR: packed manifest contains workspace-only dependency protocols:\n' +
    '  dependencies.@kb-labs/sdk=workspace:*\n',
};

describe('classifyFailure', () => {
  it('workspace: protocol in packed manifest -> package-content', () => {
    const v = classifyFailure(WORKSPACE_PROTOCOL ?? {});
    expect(v.classification).toBe('package-content');
    expect(v.rule).toBe('workspace-protocol');
    expect(v.rootCause).toContain('dependencies.@kb-labs/sdk=workspace:*');
  });

  it('EUNSUPPORTEDPROTOCOL from a clean install -> package-content', () => {
    const v = classifyFailure({ stderr: 'Error: EUNSUPPORTEDPROTOCOL Unsupported URL Type "workspace:": workspace:*' });
    expect(v.rule).toBe('workspace-protocol');
  });

  it('missing declared entry -> package-content, names the entry with a universal build hint', () => {
    const v = classifyFailure({ stderr: "ERROR: declared entry './dist/index.js' missing from packed tarball" });
    expect(v.classification).toBe('package-content');
    expect(v.rule).toBe('missing-export');
    expect(v.rootCause).toContain('./dist/index.js');
    expect(v.hint).not.toContain('kb-devkit');
    expect(v.hint).toMatch(/npm run build|build script/i);
  });

  it('unreachable staging registry -> environment with REGISTRY_UNREACHABLE and a start command', () => {
    const v = classifyFailure(REGISTRY_DOWN ?? {});
    expect(v.classification).toBe('environment');
    expect(v.request.code).toBe('KB_RELEASE_REGISTRY_UNREACHABLE');
    expect(v.rootCause).toContain('http://localhost:4873');
    expect(v.hint).toContain('kb-dev ensure verdaccio');
  });

  it('PROCESS_TIMEOUT with partial stdout and no other evidence -> suspected-flake / CHECK_TIMEOUT', () => {
    const v = classifyFailure(TIMEOUT_PARTIAL ?? {});
    expect(v.classification).toBe('suspected-flake');
    expect(v.request.code).toBe('KB_RELEASE_CHECK_TIMEOUT');
    expect(v.timedOut).toBe(true);
    expect(v.rootCause).toContain('partial output');
  });

  it('timeout with no output says nothing was captured', () => {
    const v = classifyFailure({ error: 'PROCESS_TIMEOUT' });
    expect(v.rootCause).toContain('no output was captured');
  });

  it('precedence: content evidence beats a timeout', () => {
    const v = classifyFailure({ error: 'Process terminated: timeout', stderr: 'declared entry \'x.js\' missing from packed tarball' });
    expect(v.classification).toBe('package-content');
    expect(v.timedOut).toBe(true);
  });

  it('precedence: unreachable registry beats a timeout', () => {
    const v = classifyFailure({ error: 'Process terminated: timeout', stderr: 'staging registry unreachable at http://x:1' });
    expect(v.classification).toBe('environment');
  });

  it('ENOSPC and exit 137 -> ci-infrastructure', () => {
    expect(classifyFailure({ stderr: 'npm ERR! ENOSPC: no space left on device' }).classification).toBe('ci-infrastructure');
    expect(classifyFailure({ exitCode: 137, error: 'exit code 137' }).classification).toBe('ci-infrastructure');
  });

  it('ECONNRESET -> suspected-flake, ECONNREFUSED -> environment', () => {
    expect(classifyFailure({ stderr: 'read ECONNRESET' }).classification).toBe('suspected-flake');
    expect(classifyFailure({ stderr: 'connect ECONNREFUSED 127.0.0.1:4873' }).classification).toBe('environment');
  });

  it('bare `exit code N` with no output -> unknown, honestly', () => {
    const v = classifyFailure({ error: 'exit code 3', exitCode: 3 });
    expect(v.classification).toBe('unknown');
    expect(v.rootCause).toContain('exit code 3');
  });
});

describe('buildReleaseRunReport', () => {
  const results: CheckResult[] = [
    { id: 'dist-exports', ok: true, timingMs: 500 },
    {
      id: 'pack-install',
      ok: false,
      timingMs: 90_000,
      details: REGISTRY_DOWN,
      packages: [
        { path: '/repo/core/core-runtime', ok: false, details: TIMEOUT_PARTIAL },
        { path: '/repo/core/config', ok: true },
        { path: '/repo/sdk/sdk', ok: false, details: REGISTRY_DOWN },
        { path: '/repo/plugins/release/src/core', ok: false, details: WORKSPACE_PROTOCOL },
      ],
    },
    { id: 'lint-docs', ok: false, optional: true, timingMs: 5, details: { error: 'exit code 2', exitCode: 2 } },
  ];

  const report = buildReleaseRunReport({
    results,
    flow: 'platform',
    packages: [
      { name: '@kb-labs/core-runtime', path: '/repo/core/core-runtime' },
      { name: '@kb-labs/sdk', path: '/repo/sdk/sdk' },
      { name: '@kb-labs/release/core', path: '/repo/plugins/release/src/core' },
    ],
    now: new Date('2026-09-26T10:00:00Z'),
  });

  it('surfaces ALL failing packages, not only the first', () => {
    const packInstall = report.failures.filter(f => f.checkId === 'pack-install');
    expect(packInstall.map(f => f.package).sort()).toEqual([
      '@kb-labs/core-runtime',
      '@kb-labs/release/core',
      '@kb-labs/sdk',
    ]);
  });

  it('classifies each failure independently and counts them', () => {
    const byPkg = Object.fromEntries(report.failures.map(f => [f.package, f.classification]));
    expect(byPkg['@kb-labs/core-runtime']).toBe('suspected-flake');
    expect(byPkg['@kb-labs/sdk']).toBe('environment');
    expect(byPkg['@kb-labs/release/core']).toBe('package-content');
    expect(report.summary.byClassification).toMatchObject({ 'suspected-flake': 1, environment: 1, 'package-content': 1, unknown: 1 });
  });

  it('separates blocking from optional failures and keeps ok=false', () => {
    expect(report.summary.blockingFailures).toBe(3);
    expect(report.summary.optionalFailures).toBe(1);
    expect(report.ok).toBe(false);
    expect(report.failures.find(f => f.checkId === 'lint-docs')?.error.severity).toBe('warning');
  });

  it('report.ok is true when only optional checks failed', () => {
    const r = buildReleaseRunReport({ results: [{ id: 'x', ok: false, optional: true, details: { error: 'boom' } }] });
    expect(r.ok).toBe(true);
  });

  it('groups by package and builds a stage table with summed durations', () => {
    expect(report.byPackage.map(g => g.package)).toContain('@kb-labs/sdk');
    expect(report.stages).toEqual([{ stage: 'checks', status: 'failed', durationMs: 90_505, log: undefined }]);
    expect(report.checks.find(c => c.id === 'pack-install')).toMatchObject({ status: 'failed', failedPackages: 3 });
  });

  it('attaches envelope-compatible errors with resume action', () => {
    const f = report.failures.find(x => x.package === '@kb-labs/sdk')!;
    expect(f.error).toMatchObject({ code: 'KB_RELEASE_REGISTRY_UNREACHABLE', area: 'release', stage: 'preflight', retryable: true });
    expect(f.resumeCommand).toBe('pnpm kb release checks run --flow platform');
    expect(f.error.actions?.[0]?.command).toBe(f.resumeCommand);
  });

  it('is JSON-serialisable without loss', () => {
    expect(JSON.parse(JSON.stringify(report))).toEqual(JSON.parse(JSON.stringify(report)));
    expect(JSON.parse(JSON.stringify(report)).failures).toHaveLength(4);
  });

  it('keeps partial stdout of a timeout as a redacted excerpt', () => {
    const f = report.failures.find(x => x.package === '@kb-labs/core-runtime')!;
    expect(f.timedOut).toBe(true);
    expect(f.outputExcerpt).toContain('Installing packed artifact into a clean consumer');
  });
});

describe('renderRunReportMarkdown', () => {
  const report = buildReleaseRunReport({
    results: [{ id: 'pack-install', ok: false, details: REGISTRY_DOWN, timingMs: 2500 }],
    flow: 'platform',
    now: new Date('2026-09-26T10:00:00Z'),
  });
  const md = renderRunReportMarkdown(report);

  it('renders stage table, failure section and next command', () => {
    expect(md).toContain('# Release run report');
    expect(md).toContain('| Stage | Status | Duration | Log |');
    expect(md).toContain('| checks | failed | 2.5s | - |');
    expect(md).toContain('**environment**');
    expect(md).toContain('KB_RELEASE_REGISTRY_UNREACHABLE');
    expect(md).toContain('`pnpm kb release checks run --flow platform`');
  });

  it('renders a clean report without a failures section', () => {
    const ok = renderRunReportMarkdown(buildReleaseRunReport({ results: [{ id: 'a', ok: true, timingMs: 1 }] }));
    expect(ok).toContain('PASSED');
    expect(ok).toContain('No failures.');
  });

  it('renderFailureLines gives cause, hint and next', () => {
    const lines = renderFailureLines(report.failures);
    expect(lines[0]).toContain('pack-install');
    expect(lines.some(l => l.startsWith('  Cause:'))).toBe(true);
    expect(lines[lines.length - 1]).toMatch(/^Next: /);
  });
});

describe('redact', () => {
  it('removes tokens and home paths', () => {
    const out = redact('//registry/:_authToken=abc123secret\nnpm_abcdefghijklmnopqrstuvwx at /Users/kirill/work/x');
    expect(out).not.toContain('abc123secret');
    expect(out).not.toContain('npm_abcdefghijklmnopqrstuvwx');
    expect(out).not.toContain('/Users/kirill');
    expect(out).toContain('~/work/x');
  });
});

describe('KB_RELEASE codes', () => {
  it('covers every code returned by release checks in the platform catalog', () => {
    const releaseCodes = errorCatalog.codes.filter((entry) => entry.area === 'release');
    expect(releaseCodes.length).toBeGreaterThan(0);
    for (const entry of releaseCodes) {
      expect(entry.code.startsWith('KB_RELEASE_')).toBe(true);
      expect(getCatalogEntry(entry.code)).toEqual(entry);
    }
    const sourceDirectory = fileURLToPath(new URL('../../src/core/run-report/', import.meta.url));
    const sourceFiles = readdirSync(sourceDirectory).filter((file) => file.endsWith('.ts'));
    const returnedCodes = sourceFiles.flatMap((file) => {
      const source = readFileSync(new URL(`../../src/core/run-report/${file}`, import.meta.url), 'utf8');
      return [...source.matchAll(/:\s*['"](KB_RELEASE_[A-Z0-9_]+)['"]/g)].map((match) => match[1] ?? '');
    });
    expect(returnedCodes.length).toBeGreaterThan(0);
    for (const code of returnedCodes) {
      expect(isErrorCode(code), `${code} must exist in the platform catalog`).toBe(true);
      if (isErrorCode(code)) expect(getCatalogEntry(code)?.area).toBe('release');
    }
    const e = createReleaseError({ code: 'KB_RELEASE_PROMOTE_FAILED', hint: 'x' });
    expect(Object.keys(e).sort()).toEqual(['area', 'code', 'hint', 'message', 'retryable', 'severity', 'stage']);
    expect(e.area).toBe('release');
  });
});

describe('buildReleaseRunReport — fail-late and skipped checks', () => {
  const results: CheckResult[] = [
    {
      id: 'dist-exports',
      ok: false,
      packages: [
        { path: '/repo/a', ok: true },
        { path: '/repo/b', ok: false, details: { packagePath: '/repo/b', exitCode: 1, error: 'exit code 1' } },
        { path: '/repo/c', ok: false, details: { packagePath: '/repo/c', exitCode: 1, error: 'exit code 1' } },
      ],
    },
    {
      id: 'pack-install',
      ok: false,
      skipped: true,
      skipReason: 'blocking check dist-exports failed for this package',
      packages: [
        { path: '/repo/a', ok: true },
        { path: '/repo/b', ok: false, skipped: true, skipReason: 'blocking check dist-exports failed for this package' },
        { path: '/repo/c', ok: false, skipped: true, skipReason: 'blocking check dist-exports failed for this package' },
      ],
    },
    { id: 'lint', ok: false, details: { packagePath: '/repo', exitCode: 1, error: 'exit code 1' } },
  ];

  it('lists every failure and lists skips separately, not as failures', () => {
    const report = buildReleaseRunReport({ results });
    expect(report.ok).toBe(false);
    expect(report.failures.map(f => `${f.checkId}@${f.packagePath}`)).toEqual([
      'dist-exports@/repo/b',
      'dist-exports@/repo/c',
      'lint@/repo',
    ]);
    expect(report.skipped.map(s => `${s.checkId}@${s.packagePath}`)).toEqual([
      'pack-install@/repo/b',
      'pack-install@/repo/c',
    ]);
    expect(report.summary.skipped).toBe(2);
    expect(report.summary.blockingFailures).toBe(3);
    const pack = report.checks.find(c => c.id === 'pack-install');
    expect(pack).toMatchObject({ status: 'partially-skipped', skippedPackages: 2, failedPackages: 0 });
  });

  it('renders a Skipped section with reasons', () => {
    const md = renderRunReportMarkdown(buildReleaseRunReport({ results }));
    expect(md).toContain('## Skipped');
    expect(md).toContain('blocking check dist-exports failed');
  });
});
