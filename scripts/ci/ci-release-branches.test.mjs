import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { test } from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const workflow = (name) => load(readFileSync(join(root, '.github/workflows', name), 'utf8'));

const FULL_CI_JOBS = [
  'release-build-preflight',
  'helm-chart-static',
  'launcher-v2-contracts',
  'build-tools',
  'build',
  'checks',
  'devkit-checks',
  'coverage',
  'launcher-e2e',
];

function evalCondition(expr, ctx) {
  const jsExpr = expr
    .replaceAll('github.event_name', JSON.stringify(ctx.eventName))
    .replaceAll('github.ref', JSON.stringify(ctx.ref))
    .replaceAll('inputs.run-full', JSON.stringify(ctx.runFull))
    .replaceAll('matrix.task', JSON.stringify(ctx.matrixTask))
    .replace(/startsWith\(([^,]+),\s*([^)]+)\)/g, '($1).startsWith($2)');
  return Boolean(new Function(`return (${jsExpr});`)());
}

test('ci.yml triggers on master, rc/*, and release/* pushes while keeping master-only side effects isolated', () => {
  const ci = workflow('ci.yml');
  assert.deepEqual(ci.on.push.branches, ['master', 'rc/*', 'release/*']);
  assert.equal(ci.permissions.contents, 'read');
  assert.match(ci.concurrency.group, /github\.ref/);

  // Master-only side-effect workflows must not trigger on rc/* or release/* pushes.
  for (const name of ['devkit-cas-seed.yml', 'deploy.yml']) {
    const wf = workflow(name);
    assert.deepEqual(wf.on.push.branches, ['master'], `${name} must stay restricted to master pushes`);
  }
  assert.equal(workflow('nightly-user-journey.yml').on.push, undefined);
});

test('ci.yml runs full verification on rc/* and release/* pushes without changing master push or manual/nightly behavior', () => {
  const ci = workflow('ci.yml');
  const checksSteps = ci.jobs.checks.steps;
  const shippedStep = checksSteps.find((step) => step.name === 'Run ${{ matrix.task }} (shipped lane)');
  const fullStep = checksSteps.find((step) => step.name === 'Run ${{ matrix.task }} (full nightly scope)');
  const devkitSteps = ci.jobs['devkit-checks'].steps;
  const baselineCompare = devkitSteps.find((step) => step.name === 'Compare master workspace standards against its committed snapshot');
  const strictCheck = devkitSteps.find((step) => step.name === 'Run repository checks through kb-devkit');

  const scenarios = [
    { label: 'master push', eventName: 'push', ref: 'refs/heads/master', runFull: undefined, expectFullJobs: false, expectTestStep: null, expectBaseline: null },
    { label: 'rc push', eventName: 'push', ref: 'refs/heads/rc/1.0.0', runFull: undefined, expectFullJobs: true, expectTestStep: 'full', expectBaseline: false },
    { label: 'release push', eventName: 'push', ref: 'refs/heads/release/v1.0', runFull: undefined, expectFullJobs: true, expectTestStep: 'full', expectBaseline: false },
    { label: 'workflow_dispatch on master', eventName: 'workflow_dispatch', ref: 'refs/heads/master', runFull: undefined, expectFullJobs: true, expectTestStep: 'shipped', expectBaseline: true },
    { label: 'nightly workflow_call', eventName: 'workflow_call', ref: 'refs/heads/master', runFull: true, expectFullJobs: true, expectTestStep: 'full', expectBaseline: true },
    { label: 'non-full workflow_call on rc', eventName: 'workflow_call', ref: 'refs/heads/rc/1.0.0', runFull: false, expectFullJobs: false, expectTestStep: null, expectBaseline: null },
  ];

  for (const scenario of scenarios) {
    for (const jobId of FULL_CI_JOBS) {
      assert.equal(
        evalCondition(ci.jobs[jobId].if, scenario),
        scenario.expectFullJobs,
        `${scenario.label}: unexpected ${jobId} condition result`,
      );
    }
    assert.equal(ci.jobs.deps.if, undefined, 'deps job always runs');

    if (scenario.expectFullJobs) {
      for (const task of ['test', 'test:cli']) {
        const ctx = { ...scenario, matrixTask: task };
        assert.equal(evalCondition(shippedStep.if, ctx), scenario.expectTestStep === 'shipped', `${scenario.label} (${task}): shipped step`);
        assert.equal(evalCondition(fullStep.if, ctx), scenario.expectTestStep === 'full', `${scenario.label} (${task}): full step`);
      }
      assert.equal(evalCondition(baselineCompare.if, scenario), scenario.expectBaseline, `${scenario.label}: baseline compare step`);
      assert.equal(evalCondition(strictCheck.if, scenario), !scenario.expectBaseline, `${scenario.label}: strict check step`);
    }
  }
});
