import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import test from 'node:test';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const workflow = load(readFileSync(path.join(root, '.github/workflows/reusable-installer-journey.yml'), 'utf8'));

test('installer journey uploads v3 case records and relative evidence artifacts for restoration', () => {
  const upload = workflow.jobs.journey.steps.find(step => step.uses?.startsWith('actions/upload-artifact@'));
  const restores = ['local', 'secured'].map(mode => workflow.jobs.coverage.steps.find(step => step.name === `Restore ${mode} journey results`));

  assert.ok(upload, 'journey job uploads retained results');
  assert.match(upload.if, /always\(\)/, 'results are uploaded after a journey failure');
  for (const retainedPath of [
    '.journey/reports/service-*.json',
    '.journey/reports/installer-case-*.json',
    '.journey/reports/qa-evidence/**',
    '.journey/reports/invocations/**',
  ]) {
    assert.ok(upload.with.path.includes(retainedPath), `upload must retain ${retainedPath}`);
  }

  for (const [index, restore] of restores.entries()) {
    assert.equal(restore.with.path, `.journey/reports/${['local', 'secured'][index]}`);
    assert.notEqual(restore.with['merge-multiple'], true);
  }
});

test('hosted PC-001 diagnostic runs independently of the legacy release gate', () => {
  const coverage = workflow.jobs.coverage;
  const diagnosticJob = workflow.jobs.evidence_diagnostic;
  const candidate = diagnosticJob.steps.find(step => step.name === 'Restore candidate for diagnostics');
  const preparePlan = diagnosticJob.steps.find(step => step.name === 'Prepare an independent diagnostic plan');
  const diagnostic = diagnosticJob.steps.find(step => step.name === 'Evaluate hosted PC-001.2 evidence diagnostically');
  const upload = diagnosticJob.steps.find(step => step.name === 'Upload diagnostic evidence evaluation');
  const compute = coverage.steps.find(step => step.name === 'Compute and validate full local and secured case coverage');
  const legacyGate = coverage.steps.find(step => step.name === 'Enforce local and secured release case coverage');
  assert.deepEqual(diagnosticJob.needs, ['prepare', 'journey']);
  assert.match(diagnosticJob.if, /always\(\)/);
  assert.equal(diagnosticJob['continue-on-error'], true);
  assert.equal(candidate['continue-on-error'], true);
  assert.equal(candidate.with.name, 'installer-journey-candidate');
  assert.equal(candidate.with.path, '.journey/candidate');
  assert.match(preparePlan.run, /installer-evidence-plan\.mjs/);
  assert.match(diagnostic.run, /--evidence-plan/);
  assert.match(diagnostic.run, /--level all/);
  assert.equal(diagnostic['continue-on-error'], true);
  assert.match(upload.if, /always\(\)/);
  assert.ok(!coverage.steps.some(step => step.name === 'Restore sealed candidate for independent evidence plan'));
  assert.equal(compute.env.KB_PLATFORM_ROOT, '${{ github.workspace }}');
  assert.match(compute.run, /qa coverage show --level all --mode/);
  assert.doesNotMatch(compute.run, /--evidence/);
  assert.match(legacyGate.run, /jq -e '\.releasePassed == true'/);
});

test('installer journey matrix preserves coverage diagnostics and has a 105-minute case timeout', () => {
  const compute = workflow.jobs.coverage.steps.find(step => step.name === 'Compute and validate full local and secured case coverage');

  assert.equal(workflow.jobs.journey['timeout-minutes'], 105);
  assert.match(compute.run, /error\.diagnostics/);
  assert.match(compute.run, /Coverage diagnostics for/);
});

test('installer coverage errors print their structured diagnostics', (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'installer-coverage-diagnostics-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const cli = path.join(directory, 'cli/bin/dist');
  mkdirSync(cli, { recursive: true });
  writeFileSync(path.join(cli, 'bin.js'), `
    console.log(JSON.stringify({ ok: false, error: {
      code: 'KB_RUNTIME_INPUT_INVALID', message: 'Coverage input is invalid',
      diagnostics: [{ code: 'QA_CLAIM_KIND_INVALID', severity: 'error', path: 'service-local.json', message: 'expected journey evidence' }]
    }}));
    process.exitCode = 1;
  `);

  const compute = workflow.jobs.coverage.steps.find(step => step.name === 'Compute and validate full local and secured case coverage');
  const run = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', compute.run.replaceAll('${{ inputs.require_secured }}', 'false')], { cwd: directory, encoding: 'utf8' });

  assert.equal(run.status, 1);
  assert.match(run.stderr, /Coverage diagnostics for local:/);
  assert.match(run.stderr, /QA_CLAIM_KIND_INVALID/);
  assert.match(run.stderr, /expected journey evidence/);
});

// case: S-261.3
test('installer coverage collects completed evidence after another runner crashes', (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'installer-coverage-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const reports = path.join(directory, '.journey/reports');
  const cli = path.join(directory, 'cli/bin/dist');
  mkdirSync(path.join(reports, 'local'), { recursive: true });
  mkdirSync(path.join(reports, 'secured'), { recursive: true });
  mkdirSync(cli, { recursive: true });
  writeFileSync(path.join(reports, 'local/service-local.json'), JSON.stringify({
    schema: 'kb.service-journey/v1', status: 'FAIL', steps: [{ name: 'runner crash', status: 'FAIL' }],
  }));
  writeFileSync(path.join(reports, 'secured/service-secured.json'), JSON.stringify({
    schema: 'kb.service-journey/v1', case_run: { schema: 'kb.qa-case-run/v2', mode: 'secured', claims: [] },
  }));
  writeFileSync(path.join(cli, 'bin.js'), `
    const args = process.argv.slice(2);
    if (args.includes('--run') && args[args.indexOf('--run') + 1] !== '.journey/reports/secured/service-secured.json') process.exit(1);
    const mode = args[args.indexOf('--mode') + 1];
    console.log(JSON.stringify({ ok: true, data: { schema: 'kb.qa-case-coverage/v1', mode, cases: [], releasePassed: false } }));
  `);

  const compute = workflow.jobs.coverage.steps.find(step => step.name === 'Compute and validate full local and secured case coverage');
  const run = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', compute.run.replaceAll('${{ inputs.require_secured }}', 'false')], { cwd: directory, encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Invalid local report.*service-local\.json/i);
  for (const mode of ['local', 'secured']) {
    const report = JSON.parse(readFileSync(path.join(reports, `case-coverage/case-coverage-${mode}.json`), 'utf8'));
    assert.equal(report.mode, mode);
    assert.equal(report.releasePassed, false);
  }
});

test('installer journey workspace builds set NODE_ENV=production so rspack disables dev MF DTS workers', () => {
  const buildSteps = [
    workflow.jobs.prepare.steps.find(step => step.name === 'Build affected workspace packages'),
    workflow.jobs.native_macos.steps.find(step => step.name === 'Build native Journey runner inputs'),
    workflow.jobs.coverage.steps.find(step => step.name === 'Build the case coverage CLI'),
    workflow.jobs.evidence_diagnostic.steps.find(step => step.name === 'Build the case coverage CLI for diagnostics'),
  ];

  for (const step of buildSteps) {
    assert.ok(step, 'expected workflow build step');
    assert.equal(step.env?.NODE_ENV, 'production', `${step.name} must set NODE_ENV=production`);
  }
});

test('native macOS journey builds scoped platform, workspace adapters, and QA packages instead of all affected packages', () => {
  const buildStep = workflow.jobs.native_macos.steps.find(step => step.name === 'Build native Journey runner inputs');
  assert.ok(buildStep, 'expected native_macos build step');
  assert.match(buildStep.run, /--packages "\$\(node tools\/kb-create\/scripts\/release-flow-roots\.mjs platform\),\$\(node tools\/kb-create\/scripts\/release-flow-roots\.mjs workspace-adapters\),@kb-labs\/qa"/);
  assert.doesNotMatch(buildStep.run, /--affected/);
  const adapters = spawnSync('node', ['tools/kb-create/scripts/release-flow-roots.mjs', 'workspace-adapters'], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.equal(adapters.status, 0, adapters.stderr);
  const adapterSet = new Set(adapters.stdout.trim().split(',').filter(Boolean));
  for (const pkg of [
    '@kb-labs/adapters-openai',
    '@kb-labs/adapters-workspace-localfs',
    '@kb-labs/adapters-sqlite',
    '@kb-labs/adapters-vibeproxy',
  ]) {
    assert.ok(adapterSet.has(pkg), `workspace-adapters must include ${pkg}`);
  }
});

test('native macOS journey installs and runs Playwright from e2e/studio', () => {
  const installStep = workflow.jobs.native_macos.steps.find(step => step.name === 'Install isolated Playwright browser');
  assert.ok(installStep, 'expected native_macos Playwright install step');
  assert.equal(installStep.run, 'corepack pnpm --dir e2e/studio exec playwright install chromium');
  const nativeRun = readFileSync(path.join(root, 'e2e/journey/native-run.sh'), 'utf8');
  assert.match(nativeRun, /KB_JOURNEY_STUDIO_PLAYWRIGHT_BIN="\$ROOT\/e2e\/studio\/node_modules\/\.bin\/playwright"/);
});

test('journey batch preserves partial reports and summarizes invocation timings on timeout', () => {
  const batchWorkflow = load(readFileSync(path.join(root, '.github/workflows/journey-batch.yml'), 'utf8'));
  for (const mode of ['local', 'secured']) {
    const job = batchWorkflow.jobs[mode];
    const preserve = job.steps.find(step => step.name === 'Preserve partial reports and invocation timings');
    assert.ok(preserve, `expected ${mode} preserve step`);
    assert.equal(preserve.if, 'always()');
    assert.match(preserve.run, /interrupted-reports/);
    assert.match(preserve.run, /calls\.jsonl/);
  }
});
