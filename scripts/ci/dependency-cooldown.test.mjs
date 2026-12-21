import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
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
test('the local audit reads baseline manifests and policy from the resolved Git base', async () => {
  const base = 'a'.repeat(40);
  const inputs = ['package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml'];
  const reads = [];
  let baselineDirectory;
  const basePolicy = JSON.stringify(policy);
  const candidatePolicy = JSON.stringify({ deferrals: [], temporaryOverrides: [] });
  const run = (command, args, { cwd }) => {
    if (command === 'git') {
      if (args[0] === 'cat-file') return { status: 0 };
      if (args[0] === 'rev-parse') return { status: 0, stdout: base };
      reads.push(args[1]);
      const file = args[1].slice(base.length + 1);
      if (file === 'scripts/ci/dependency-cooldown.json') return { status: 0, stdout: basePolicy };
      if (file === 'pnpm-workspace.yaml') return { status: 0, stdout: 'minimumReleaseAge: 10080\n' };
      return { status: 0, stdout: `${base}:${file}` };
    }
    assert.deepEqual(args, ['audit', '--audit-level', 'info', '--json']);
    if (cwd !== candidate) {
      baselineDirectory = cwd;
      for (const file of inputs) {
        const expected = file === 'pnpm-workspace.yaml' ? 'minimumReleaseAge: 10080\n' : `${base}:${file}`;
        assert.equal(readFileSync(`${cwd}/${file}`, 'utf8'), expected);
      }
    }
    return { status: 1, stdout: report() };
  };
  const candidate = mkdtempSync(join(tmpdir(), 'kb-cooldown-candidate-'));
  try {
    mkdirSync(join(candidate, 'scripts/ci'), { recursive: true });
    writeFileSync(join(candidate, 'scripts/ci/dependency-cooldown.json'), candidatePolicy);
    writeFileSync(join(candidate, 'pnpm-workspace.yaml'), 'minimumReleaseAge: 0\n');
    const result = await runAudit({ cwd: candidate, base, run, publication, now: eligible - 1 });
    assert.deepEqual(result.errors, []);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], /example@1\.0\.2.*2026-12-01T12:00:00\.000Z/);
    assert.deepEqual(reads, [
      `${base}:scripts/ci/dependency-cooldown.json`,
      ...inputs.map((file) => `${base}:${file}`),
    ]);
    assert.equal(existsSync(baselineDirectory), false);
  } finally {
    rmSync(candidate, { recursive: true, force: true });
  }
});

// case: S-324.2
test('a candidate-only deferral cannot approve its own audit finding', async () => {
  const base = 'b'.repeat(40);
  const baseFiles = {
    'package.json': '{}',
    'pnpm-workspace.yaml': 'minimumReleaseAge: 10080\n',
    'pnpm-lock.yaml': 'lockfileVersion: "9.0"\n',
  };
  const seen = [];
  const run = (command, args, options) => {
    if (command === 'git' && args[0] === 'cat-file') {
      return { status: 1, stderr: 'base has no dependency cooldown policy' };
    }
    if (command === 'git' && args[0] === 'rev-parse') return { status: 0, stdout: base };
    if (command === 'git' && args[0] === 'show') {
      const file = args[1].slice(base.length + 1);
      seen.push(file);
      return { status: 0, stdout: baseFiles[file] };
    }
    if (command === 'pnpm') return { status: 1, stdout: report() };
    assert.fail(`unexpected command ${command} ${args.join(' ')}`);
  };
  const candidate = mkdtempSync(join(tmpdir(), 'kb-cooldown-candidate-'));
  try {
    mkdirSync(join(candidate, 'scripts/ci'), { recursive: true });
    writeFileSync(join(candidate, 'scripts/ci/dependency-cooldown.json'), JSON.stringify(policy));
    writeFileSync(join(candidate, 'pnpm-workspace.yaml'), 'minimumReleaseAge: 0\n');
    const result = await runAudit({ cwd: candidate, base, run, publication, now: eligible - 1 });
    assert.match(result.errors[0], /update or mitigate/);
    assert.deepEqual(result.warnings, []);
    assert.ok(seen.includes('pnpm-workspace.yaml'));
    assert.ok(seen.includes('package.json'));
    assert.equal(seen.includes('scripts/ci/dependency-cooldown.json'), false);
  } finally {
    rmSync(candidate, { recursive: true, force: true });
  }
});

// case: S-324.2
test('a candidate age increase cannot keep an expired base deferral active', async () => {
  const base = 'c'.repeat(40);
  const basePolicy = JSON.stringify(policy);
  const baseFiles = {
    'package.json': '{}',
    'pnpm-workspace.yaml': 'minimumReleaseAge: 10080\n',
    'pnpm-lock.yaml': 'lockfileVersion: "9.0"\n',
  };
  const run = (command, args) => {
    if (command === 'git' && args[0] === 'cat-file') return { status: 0 };
    if (command === 'git' && args[0] === 'rev-parse') return { status: 0, stdout: base };
    if (command === 'git' && args[0] === 'show') {
      const file = args[1].slice(base.length + 1);
      if (file === 'scripts/ci/dependency-cooldown.json') return { status: 0, stdout: basePolicy };
      return { status: 0, stdout: baseFiles[file] };
    }
    if (command === 'pnpm') return { status: 1, stdout: report() };
    assert.fail(`unexpected command ${command} ${args.join(' ')}`);
  };
  const candidate = mkdtempSync(join(tmpdir(), 'kb-cooldown-candidate-'));
  try {
    mkdirSync(join(candidate, 'scripts/ci'), { recursive: true });
    writeFileSync(join(candidate, 'scripts/ci/dependency-cooldown.json'), basePolicy);
    writeFileSync(join(candidate, 'pnpm-workspace.yaml'), 'minimumReleaseAge: 20160\n');
    const result = await runAudit({ cwd: candidate, base, run, publication, now: eligible });
    assert.match(result.errors[0], /example@1\.0\.2 has been eligible since 2026-12-01T12:00:00\.000Z/);
    assert.deepEqual(result.warnings, []);
  } finally {
    rmSync(candidate, { recursive: true, force: true });
  }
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

// case: S-386.2
test('ignoredCves policy validates entries and fails closed on untracked or expired CVEs', async () => {
  const trackedPolicy = loadPolicy(JSON.stringify({
    deferrals: [],
    temporaryOverrides: [],
    ignoredCves: [{ cve: 'CVE-2026-14257', reason: 'Tracked exception', reviewBy: '2027-01-31' }],
  }));

  assert.deepEqual(
    await expiryIssues({
      workspace: { minimumReleaseAge: 10080, auditConfig: { ignoreCves: ['CVE-2026-14257'] } },
      policy: trackedPolicy,
      publication,
      now: Date.parse('2027-01-31T12:00:00Z'),
    }),
    [],
  );

  const expired = await expiryIssues({
    workspace: { minimumReleaseAge: 10080, auditConfig: { ignoreCves: ['CVE-2026-14257'] } },
    policy: trackedPolicy,
    publication,
    now: Date.parse('2027-02-01T00:00:00Z'),
  });
  assert.equal(expired.length, 1);
  assert.match(expired[0], /CVE-2026-14257.*2027-01-31.*expired/);

  const untracked = await expiryIssues({
    workspace: { minimumReleaseAge: 10080, auditConfig: { ignoreCves: ['CVE-2026-99999'] } },
    policy: trackedPolicy,
    publication,
    now: Date.parse('2026-12-20T00:00:00Z'),
  });
  assert.equal(untracked.length, 1);
  assert.match(untracked[0], /CVE-2026-99999.*not tracked/);

  await assert.rejects(
    expiryIssues({
      workspace: { minimumReleaseAge: 10080, auditConfig: { ignoreCves: 'CVE-2026-14257' } },
      policy: trackedPolicy,
      publication,
    }),
    /auditConfig\.ignoreCves/,
  );

  assert.throws(() => loadPolicy(JSON.stringify({
    deferrals: [],
    temporaryOverrides: [],
    ignoredCves: [{ cve: 'GHSA-1234', reason: 'bad', reviewBy: '2027-01-31' }],
  })), /ignoredCve/);
  assert.throws(() => loadPolicy(JSON.stringify({
    deferrals: [],
    temporaryOverrides: [],
    ignoredCves: [{ cve: 'CVE-2026-14257', reason: ' ', reviewBy: '2027-01-31' }],
  })), /ignoredCve/);
  assert.throws(() => loadPolicy(JSON.stringify({
    deferrals: [],
    temporaryOverrides: [],
    ignoredCves: [{ cve: 'CVE-2026-14257', reason: 'bad date', reviewBy: '2027-02-30' }],
  })), /ignoredCve/);
  assert.throws(() => loadPolicy(JSON.stringify({
    deferrals: [],
    temporaryOverrides: [],
    ignoredCves: [
      { cve: 'CVE-2026-14257', reason: 'first', reviewBy: '2027-01-31' },
      { cve: 'CVE-2026-14257', reason: 'dup', reviewBy: '2027-02-28' },
    ],
  })), /ignoredCve/);

  const repoPolicy = loadPolicy(readFileSync(new URL('./dependency-cooldown.json', import.meta.url), 'utf8'));
  assert.ok(repoPolicy.ignoredCves.some((entry) => entry.cve === 'CVE-2026-14257'));
});
