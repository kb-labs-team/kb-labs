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
test('nightly master CI builds once, seeds CAS on master, and runs sharded unit + full checks', () => {
  const ci = workflow('ci.yml');
  const buildSteps = ci.jobs.build.steps;
  const run = (steps, name) => steps.find((step) => step.name === name)?.run ?? '';
  assert.match(run(buildSteps, 'Build workspace and seed remote CAS'), /kb-devkit run build/);
  assert.match(run(ci.jobs['unit-shards'].steps, 'Run unit test shard'), /--no-deps --concurrency 2/);
  const standardsSteps = ci.jobs['devkit-checks'].steps;
  const standardsCompare = standardsSteps.find((step) => step.name === 'Compare master workspace standards against its committed snapshot');
  assert.equal(standardsCompare.if, "github.ref == 'refs/heads/master' || inputs.run-full == true || inputs.run_full == true");
  assert.match(standardsCompare.run, /devkit-baseline\.mjs "\$report" "\$SOURCE_SHA"/);
  const strictCheck = standardsSteps.find((step) => step.name === 'Run repository checks through kb-devkit');
  assert.equal(strictCheck.if, "github.ref != 'refs/heads/master' && inputs.run-full != true && inputs.run_full != true");
  assert.equal(strictCheck.run, './tools/kb-devkit/kb-devkit check --exclude go-module-suite');
  assert.equal(run(ci.jobs.coverage.steps, 'Run coverage'), 'pnpm coverage');
});

// case: S-261.12
test('nightly report includes full master CI and both journey outcomes', () => {
  const nightly = workflow('nightly-user-journey.yml');
  const scoreStep = nightly.jobs.report.steps.find((step) => step.name === 'Generate kb-journey audit and Release Readiness Scorecard');
  assert.ok(scoreStep, 'nightly report must generate the Release Readiness Scorecard');
  for (const [id, envName] of [['installer', 'INSTALLER_RESULT'], ['platform-e2e', 'PLATFORM_RESULT'], ['master-ci', 'MASTER_CI_RESULT'], ['master-smoke', 'MASTER_SMOKE_RESULT']]) {
    assert.ok(nightly.jobs.report.needs.includes(id));
    assert.equal(scoreStep.env?.[envName], `\${{ needs.${id}.result }}`);
  }
  assert.match(scoreStep.run, /kb\.release-scorecard\/v1/);
  assert.match(scoreStep.run, /kb-journey audit/);
  assert.match(scoreStep.run, /--studio-e2e-dir \.\.\/\.\.\/e2e\/studio/);
  assert.match(scoreStep.run, /if \(!report\.passed\)/);
  assert.equal(scoreStep.env?.JOURNEY_MODE, '${{ needs.schedule-gate.outputs.journey_mode }}');
  assert.equal(scoreStep.env?.PLATFORM_REQUIRED, '${{ needs.schedule-gate.outputs.run_heavy_e2e }}');
  assert.equal(nightly.jobs.installer.with.os_filter, '${{ needs.schedule-gate.outputs.os_filter }}');
  for (const id of ['build-local-candidate', 'installer', 'platform-e2e', 'master-ci', 'master-smoke', 'report']) {
    assert.ok(nightly.jobs[id].needs.includes('schedule-gate'), `${id} must depend on schedule-gate`);
    assert.match(nightly.jobs[id].if, /needs\.schedule-gate\.outputs\.should_run == 'true'/, `${id} must respect schedule-gate should_run`);
  }
});

// case: S-261.12
test('nightly grants every permission requested by jobs in reusable ci.yml', () => {
  const rank = { none: 0, read: 1, write: 2 };
  const nightly = workflow('nightly-user-journey.yml');
  const ci = workflow('ci.yml');
  const required = { ...(ci.permissions ?? {}) };
  for (const job of Object.values(ci.jobs ?? {})) {
    for (const [scope, level] of Object.entries(job.permissions ?? {})) {
      if ((rank[level] ?? 0) > (rank[required[scope]] ?? 0)) {
        required[scope] = level;
      }
    }
  }
  assert.equal(required.actions, 'write', 'ci.yml prune-caches requires actions: write');
  for (const [label, granted] of [
    ['nightly top-level permissions', nightly.permissions ?? {}],
    ['nightly jobs.master-ci.permissions', nightly.jobs['master-ci'].permissions ?? {}],
  ]) {
    for (const [scope, level] of Object.entries(required)) {
      assert.ok(
        (rank[granted[scope]] ?? 0) >= (rank[level] ?? 0),
        `${label} must grant ${scope}: ${level} (got ${granted[scope] ?? 'none'})`,
      );
    }
  }
});
