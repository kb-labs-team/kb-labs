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
  const local = workflow.jobs.coverage.steps.find(step => step.name === 'Restore local journey results');
  const secured = workflow.jobs.coverage.steps.find(step => step.name === 'Restore secured journey results');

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

  for (const [mode, restore] of [['local', local], ['secured', secured]]) {
    assert.equal(restore.with.path, `.journey/reports/${mode}`);
    assert.equal(restore.with.pattern, `service-journey-results-${mode}-*`);
    assert.notEqual(restore.with['merge-multiple'], true, 'restoration preserves artifact scopes');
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
  const legacyGate = coverage.steps.find(step => step.name === 'Enforce required release case coverage');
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
  const run = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', compute.run], { cwd: directory, encoding: 'utf8' });

  assert.equal(run.status, 1);
  assert.match(run.stderr, /Coverage diagnostics for local:/);
  assert.match(run.stderr, /QA_CLAIM_KIND_INVALID/);
  assert.match(run.stderr, /expected journey evidence/);
});

// case: S-261.2
test('only the supplemental secured job is advisory for the release caller', () => {
  const { journey, coverage, native_macos: macos } = workflow.jobs;
  assert.equal(workflow.on.workflow_call.inputs.require_secured.default, false);
  assert.equal(journey['continue-on-error'], "${{ matrix.case.mode == 'secured' && !inputs.require_secured }}");
  assert.notEqual(macos['continue-on-error'], true);
  assert.notEqual(coverage['continue-on-error'], true);
  assert.match(coverage.steps.find(step => step.name?.startsWith('Require one exact release candidate')).run,
    /--reports \.journey\/reports\/local/);
  const outcome = journey.steps.find(step => step.name === 'Record journey job outcome');
  assert.equal(outcome.if, 'always()');
  assert.equal(outcome.env.JOURNEY_STATUS, '${{ job.status }}');
  assert.ok(journey.steps.find(step => step.uses?.startsWith('actions/upload-artifact@'))
    .with.path.includes('.journey/reports/installer-journey-job.json'));
  const nightly = load(readFileSync(path.join(root, '.github/workflows/nightly-user-journey.yml'), 'utf8'));
  assert.equal(nightly.jobs.installer.with.require_secured, true);
});

// case: S-261.2
for (const state of ['failed', 'crashed', 'missing', 'malformed', 'blocked']) {
  for (const mode of ['local', 'secured']) {
    test(`Release 1 gate treats a ${state} ${mode} result according to its mode`, (t) => {
      const directory = mkdtempSync(path.join(tmpdir(), 'installer-mode-coverage-'));
      t.after(() => rmSync(directory, { recursive: true, force: true }));
      const reports = path.join(directory, '.journey/reports');
      const cli = path.join(directory, 'cli/bin/dist');
      mkdirSync(cli, { recursive: true });
      for (const input of ['local', 'secured']) {
        const scope = path.join(reports, input, `service-journey-results-${input}-ubuntu-fixture`);
        mkdirSync(scope, { recursive: true });
        const outcome = input === mode ? state : 'passed';
        if (outcome === 'missing') continue;
        writeFileSync(path.join(scope, `service-${input}.json`),
          outcome === 'malformed' ? '{broken' : JSON.stringify({
            mode: input, outcome,
            case_run: outcome === 'crashed' ? null : { mode: input },
            steps: outcome === 'crashed' ? [{ name: 'runner crash', status: 'FAIL' }] : [],
          }));
      }
      writeFileSync(path.join(cli, 'bin.js'), `
        const { readFileSync } = require('node:fs');
        const args = process.argv.slice(2);
        const mode = args[args.indexOf('--mode') + 1];
        const files = args.includes('--run') ? args[args.indexOf('--run') + 1].split(',') : [];
        const reports = files.map(file => JSON.parse(readFileSync(file)));
        if (reports.some(report => report.mode !== mode)) process.exit(2);
        const releasePassed = reports.length > 0 && reports.every(report => report.outcome === 'passed');
        console.log(JSON.stringify({ ok: true, data: { schema: 'kb.qa-case-coverage/v1', mode, cases: [], releasePassed } }));
      `);

      const compute = workflow.jobs.coverage.steps.find(step => step.name === 'Compute and validate full local and secured case coverage');
      const enforce = workflow.jobs.coverage.steps.find(step => step.name === 'Enforce required release case coverage');
      const run = (step, requireSecured) => spawnSync('bash', ['-e', '-o', 'pipefail', '-c', step.run], {
        cwd: directory, encoding: 'utf8', env: { ...process.env, REQUIRE_SECURED: String(requireSecured) },
      });
      const computeResult = run(compute, false);
      const gateResult = run(enforce, false);
      assert.equal(computeResult.status || gateResult.status, mode === 'local' ? 1 : 0,
        computeResult.stderr + gateResult.stderr);
      for (const input of ['local', 'secured']) {
        const report = JSON.parse(readFileSync(path.join(reports, `case-coverage/case-coverage-${input}.json`), 'utf8'));
        assert.equal(report.mode, input);
        assert.equal(report.releasePassed, input !== mode);
      }
      if (mode === 'secured') {
        const nightlyCompute = run(compute, true);
        const nightlyGate = run(enforce, true);
        assert.equal(nightlyCompute.status || nightlyGate.status, 1, nightlyCompute.stderr + nightlyGate.stderr);
      }
    });
  }
}
