import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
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
  'coverage',
  'launcher-e2e',
];

function evalCondition(expr, ctx) {
  const jsExpr = expr
    .replaceAll('github.event_name', JSON.stringify(ctx.eventName))
    .replaceAll('github.ref', JSON.stringify(ctx.ref))
    .replaceAll('inputs.run-full', JSON.stringify(ctx.runFull))
    .replaceAll('inputs.run_full', JSON.stringify(ctx.runFullDispatch))
    .replaceAll('inputs.skip-release-preflight', JSON.stringify(ctx.skipPreflight))
    .replaceAll('matrix.task', JSON.stringify(ctx.matrixTask))
    .replace(/startsWith\(([^,]+),\s*([^)]+)\)/g, '($1).startsWith($2)');
  return Boolean(new Function(`return (${jsExpr});`)());
}

test('ci.yml triggers on master, rc/*, and release/* pushes and absorbs devkit-cas-seed.yml', () => {
  const ci = workflow('ci.yml');
  assert.deepEqual(ci.on.push.branches, ['master', 'rc/*', 'release/*']);
  assert.equal(ci.permissions.contents, 'read');
  assert.match(ci.concurrency.group, /github\.ref/);
  assert.equal(existsSync(join(root, '.github/workflows/devkit-cas-seed.yml')), false);
  assert.equal(existsSync(join(root, '.github/workflows/deploy.yml')), false);
  assert.equal(workflow('nightly-user-journey.yml').on.push, undefined);
});

test('ci.yml runs lean authoritative verification on master push and full verification on rc/*, release/*, and nightly', () => {
  const ci = workflow('ci.yml');
  assert.equal(ci.jobs.deps.if, undefined);
  assert.equal(ci.jobs.build.if, undefined);
  assert.equal(ci.jobs['unit-shards'].if, undefined);
  assert.equal(ci.jobs['devkit-checks'].if, undefined);
  assert.equal(ci.jobs['go-module-suite'].if, undefined);
  assert.equal(ci.jobs['source-verification'].if, undefined);

  const scenarios = [
    { label: 'master push', eventName: 'push', ref: 'refs/heads/master', runFull: undefined, runFullDispatch: false, skipPreflight: undefined, expectFullJobs: false },
    { label: 'rc push', eventName: 'push', ref: 'refs/heads/rc/1.0.0', runFull: undefined, runFullDispatch: undefined, skipPreflight: undefined, expectFullJobs: true },
    { label: 'release push', eventName: 'push', ref: 'refs/heads/release/v1.0', runFull: undefined, runFullDispatch: undefined, skipPreflight: undefined, expectFullJobs: true },
    { label: 'workflow_dispatch default', eventName: 'workflow_dispatch', ref: 'refs/heads/master', runFull: undefined, runFullDispatch: false, skipPreflight: undefined, expectFullJobs: false },
    { label: 'workflow_dispatch run_full', eventName: 'workflow_dispatch', ref: 'refs/heads/master', runFull: undefined, runFullDispatch: true, skipPreflight: undefined, expectFullJobs: true },
    { label: 'nightly workflow_call', eventName: 'workflow_call', ref: 'refs/heads/master', runFull: true, runFullDispatch: false, skipPreflight: false, expectFullJobs: true },
  ];

  for (const scenario of scenarios) {
    for (const jobId of FULL_CI_JOBS) {
      assert.equal(
        evalCondition(ci.jobs[jobId].if, scenario),
        scenario.expectFullJobs,
        `${scenario.label}: unexpected ${jobId} condition result`,
      );
    }
  }
  assert.equal(
    evalCondition(ci.jobs['release-build-preflight'].if, {
      eventName: 'workflow_call', ref: 'refs/heads/master', runFull: true, skipPreflight: true,
    }),
    false,
    'nightly live mode skips duplicate release-build-preflight in ci.yml',
  );
});
