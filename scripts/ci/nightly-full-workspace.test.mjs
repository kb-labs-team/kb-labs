import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { test } from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const workflow = (name) => load(readFileSync(join(root, '.github/workflows', name), 'utf8'));

// case: S-261.12
test('nightly calls the reusable full master CI on its exact SHA', () => {
  const nightly = workflow('nightly-user-journey.yml');
  const masterCI = workflow('ci.yml');
  assert.equal(nightly.jobs['master-ci'].uses, './.github/workflows/ci.yml');
  assert.equal(nightly.jobs['master-ci'].with['checkout-ref'], '${{ github.sha }}');
  assert.equal(nightly.jobs['master-ci'].with['run-full'], true);
  assert.equal(masterCI.on.workflow_call.inputs['checkout-ref'].required, true);
  assert.equal(masterCI.on.workflow_call.inputs['run-full'].required, true);
  assert.equal(masterCI.jobs.build.steps.find((step) => step.uses?.startsWith('actions/checkout@')).with.ref, '${{ env.CI_SOURCE_SHA }}');
  assert.equal(masterCI.jobs['build-tools'].with['checkout-ref'], '${{ inputs.checkout-ref || github.sha }}');
});

// case: S-261.12
test('nightly master CI builds once and runs all uncached workspace tasks', () => {
  const ci = workflow('ci.yml');
  const buildSteps = ci.jobs.build.steps;
  const checkSteps = ci.jobs.checks.steps;
  const run = (steps, name) => steps.find((step) => step.name === name)?.run ?? '';
  assert.match(run(buildSteps, 'Build (devkit, topological, no cache)'), /run build --no-cache/);
  assert.match(run(checkSteps, 'Run ${{ matrix.task }} (lint / type-check)'), /\$\{\{ matrix\.task \}\} --no-cache/);
  const fullTests = run(checkSteps, 'Run ${{ matrix.task }} (full nightly scope)');
  assert.equal(fullTests, './tools/kb-devkit/kb-devkit run ${{ matrix.task }} --no-cache');
  assert.doesNotMatch(fullTests, /--lane/);
  const standardsSteps = ci.jobs['devkit-checks'].steps;
  const standardsCompare = standardsSteps.find((step) => step.name === 'Compare master workspace standards against its committed snapshot');
  assert.equal(standardsCompare.if, "github.ref == 'refs/heads/master' || inputs.run-full == true || github.event_name == 'workflow_dispatch'");
  assert.match(standardsCompare.run, /devkit-baseline\.mjs "\$report" "\$CI_SOURCE_SHA"/);
  const sourceProof = standardsSteps.find((step) => step.name === 'Verify workspace check source SHA');
  assert.equal(sourceProof.env.EXPECTED_SHA, '${{ env.CI_SOURCE_SHA }}');
  assert.match(sourceProof.run, /git rev-parse HEAD/);
  const strictCheck = standardsSteps.find((step) => step.name === 'Run repository checks through kb-devkit');
  assert.equal(strictCheck.if, "github.ref != 'refs/heads/master' && inputs.run-full != true && github.event_name != 'workflow_dispatch'");
  assert.equal(strictCheck.run, './tools/kb-devkit/kb-devkit check');
  assert.equal(run(ci.jobs.coverage.steps, 'Run coverage'), 'pnpm coverage');
});

// case: S-261.12
test('nightly report includes full master CI and both journey outcomes', () => {
  const nightly = workflow('nightly-user-journey.yml');
  for (const [id, envName] of [['installer', 'INSTALLER_RESULT'], ['platform-e2e', 'PLATFORM_RESULT'], ['master-ci', 'MASTER_CI_RESULT'], ['master-smoke', 'MASTER_SMOKE_RESULT']]) {
    assert.ok(nightly.jobs.report.needs.includes(id));
    assert.ok(nightly.jobs.report.steps.some((step) => (step.env?.[envName] ?? '').includes(`needs.${id}.result`)));
  }
  const verdict = nightly.jobs.report.steps.find((step) => step.name === 'Fail when required capability checks failed');
  assert.match(verdict.run, /MASTER_CI_RESULT/);
  assert.match(verdict.run, /PLATFORM_RESULT/);
  const previous = nightly.jobs.report.steps.find((step) => step.name === 'Download previous nightly JSON artifact');
  assert.match(previous.run, /--branch master/,
    'verification-branch runs must compare only with the production master baseline');
});
