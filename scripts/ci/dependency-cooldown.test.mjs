import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import {
  auditFindings, auditIssues, expiryIssues, loadPolicy, runAudit,
} from './dependency-cooldown.mjs';

const advisory = 'GHSA-abcd-efgh-2345';
const published = '2026-11-24T12:00:00Z';
const eligible = Date.parse('2026-12-01T12:00:00Z');
const workspace = { minimumReleaseAge: 10080 };
const publication = async () => published;
const policy = {
  deferrals: [{ advisory, package: 'example', fixedVersion: '1.0.2', reason: 'Release-age window' }],
  temporaryOverrides: [],
};

function report({ severity = 'moderate', findings = [{ version: '1.0.1', paths: ['app>example'] }],
  patched = '>=1.0.2', id = advisory } = {}) {
  const counts = { info: 0, low: 0, moderate: 0, high: 0, critical: 0 };
  counts[severity] = 1;
  return JSON.stringify({ advisories: { 123: { github_advisory_id: id, module_name: 'example',
    severity, patched_versions: patched, vulnerable_versions: '<1.0.2', findings } },
    metadata: { vulnerabilities: counts } });
}

// case: S-324.1
test('existing exposure can wait until the exact instant the published fix becomes eligible', async () => {
  const findings = auditFindings(report(), 1);
  const args = { findings, baseFindings: async () => findings, policy, workspace, publication };
  const before = await auditIssues({ ...args, now: eligible - 1 });
  assert.deepEqual(before.errors, []);
  assert.match(before.warnings[0], /GHSA-abcd-efgh-2345.*example@1\.0\.2.*2026-12-01T12:00:00\.000Z/);
  const after = await auditIssues({ ...args, now: eligible });
  assert.match(after.errors[0], /eligible/);
  assert.deepEqual(after.warnings, []);
});

// case: S-324.2
test('new or more severe exposures, invalid fixes and missing publication evidence fail closed', async () => {
  const base = auditFindings(report(), 1);
  const args = { baseFindings: async () => base, policy, workspace, publication, now: eligible - 1 };
  for (const candidate of [
    { findings: [{ version: '1.0.1', paths: ['app>example', 'another>example'] }] },
    { findings: [{ version: '1.0.0', paths: ['app>example'] }] },
    { severity: 'high' }, { severity: 'critical' }, { patched: '>=2.0.0' }, { id: '' },
  ]) {
    const result = await auditIssues({ ...args, findings: auditFindings(report(candidate), 1) });
    assert.equal(result.errors.length, 1, JSON.stringify(candidate));
  }
  await assert.rejects(auditIssues({ ...args, findings: base, publication: async () => null }), /publication/);
  const missingBase = await auditIssues({ ...args, findings: base, baseFindings: async () => [] });
  assert.equal(missingBase.errors.length, 1);
  assert.throws(() => auditFindings('{"error":"registry unavailable"}', 1), /audit/);
  assert.throws(() => auditFindings(report(), 0), /audit/);
});

// case: S-324.1
// case: S-324.2
test('the local audit compares a separate snapshot from the resolved Git base and cleans it up', async () => {
  const base = 'a'.repeat(40);
  const inputs = ['package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml'];
  const reads = [];
  let baselineDirectory;
  const run = (command, args, { cwd }) => {
    if (command === 'git') {
      reads.push(args[1]);
      return { status: 0, stdout: args[1] };
    }
    assert.deepEqual(args, ['audit', '--audit-level', 'info', '--json']);
    if (cwd !== '.') {
      baselineDirectory = cwd;
      for (const file of inputs) assert.equal(readFileSync(`${cwd}/${file}`, 'utf8'), `${base}:${file}`);
    }
    return { status: 1, stdout: report() };
  };
  const result = await runAudit({ cwd: '.', base, policy, workspace, run, publication, now: eligible - 1 });
  assert.deepEqual(result.errors, []);
  assert.equal(result.warnings.length, 1);
  assert.deepEqual(reads, inputs.map((file) => `${base}:${file}`));
  assert.equal(existsSync(baselineDirectory), false);
});

// case: S-324.2
test('pnpm audit operational failures fail with diagnostics', async () => {
  const run = () => ({ status: 1, stdout: '{"error":"registry unavailable"}', stderr: '' });
  await assert.rejects(runAudit({ cwd: '.', base: 'unused', workspace, policy, run }), /pnpm audit/);
});

// case: S-324.3
test('expiry check covers scoped exclusions and temporary overrides at the boundary', async () => {
  const selector = 'tool@1.2.3>dep';
  const workspace = { minimumReleaseAge: 10080, minimumReleaseAgeExclude: ['@scope/example@1.0.2'],
    overrides: { [selector]: '2.0.0', permanent: '3.0.0' } };
  const overrides = [{ selector, value: '2.0.0', package: 'tool', version: '1.2.4', reason: 'Temporary mitigation' }];
  const args = { workspace, policy: { deferrals: [], temporaryOverrides: overrides }, publication };
  assert.deepEqual(await expiryIssues({ ...args, now: eligible - 1 }), []);
  assert.deepEqual((await expiryIssues({ ...args, now: eligible })).map((issue) => issue.split(' is due')[0]),
    ['minimumReleaseAgeExclude @scope/example@1.0.2', `overrides ${selector}`]);
  await assert.rejects(expiryIssues({ ...args, workspace: { ...workspace, minimumReleaseAgeExclude: ['@scope/*'] } }), /exact/);
  assert.throws(() => loadPolicy('{"deferrals":[{}],"temporaryOverrides":[]}'), /deferral/);
});

// case: S-324.3
test('daily security workflow checks expiry independently of a failed strict audit', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/security.yml', import.meta.url), 'utf8');
  assert.match(workflow, /schedule:\s*\n\s*- cron: '0 2 \* \* \*'/);
  assert.match(workflow, /id: install-npm[\s\S]*pnpm audit --audit-level moderate/);
  assert.match(workflow, /if: \$\{\{ !cancelled\(\) && steps\.install-npm\.outcome == 'success' \}\}\s*\n\s*run: node scripts\/ci\/dependency-cooldown\.mjs expiry/);
});
