import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { test } from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const workflow = (name) => load(readFileSync(join(root, '.github/workflows', name), 'utf8'));

// case: S-262.25
test('platform E2E reusable interface pins the immutable source SHA on every suite', () => {
  const platform = workflow('e2e-platform.yml');
  assert.equal(platform.on.workflow_call.inputs['checkout-ref'].type, 'string');
  assert.equal(platform.on.workflow_call.inputs['checkout-ref'].required, false);
  assert.equal(platform.on.workflow_call.inputs['checkout-ref'].default, '');
  assert.match(platform.concurrency.group, /inputs\.checkout-ref != '' && github\.run_id/);

  for (const id of ['prepare', 'e2e', 'e2e-mcp', 'e2e-auth', 'e2e-oauth']) {
    assert.equal(platform.jobs[id].with['checkout-ref'], '${{ inputs.checkout-ref }}', `${id} must use caller SHA`);
  }
  assert.equal(platform.on.workflow_call.inputs['use-cache'].type, 'boolean');
  assert.equal(platform.on.workflow_call.inputs['use-cache'].default, false);
  assert.equal(platform.jobs.prepare.with['cache-mode'], "${{ inputs.use-cache && inputs.checkout-ref == '' && 'read-write' || 'off' }}");
  assert.equal(platform.jobs.aggregate.steps[0].with.ref, "${{ inputs.checkout-ref || github.sha }}");
  assert.match(platform.jobs['validate-source-sha'].steps[0].run, /40-character/);
});

// case: S-262.25
test('platform aggregate fails closed across services, MCP, auth, and OAuth', () => {
  const platform = workflow('e2e-platform.yml');
  const aggregate = platform.jobs.aggregate;
  assert.deepEqual(aggregate.needs, ['e2e', 'e2e-mcp', 'e2e-auth', 'e2e-oauth']);
  assert.match(aggregate.steps.find((step) => step.name === 'Check matrix outcome').run, /--require-all/);
  assert.match(aggregate.steps.find((step) => step.name === 'Check matrix outcome').run, /needs\.e2e-auth\.result/);
  assert.match(aggregate.steps.find((step) => step.name === 'Check matrix outcome').run, /needs\.e2e-oauth\.result/);
});

// case: S-262.26
test('candidate caller does not inherit the ci-data writer job', () => {
  const platform = workflow('e2e-platform.yml');
  assert.equal(platform.jobs['flaky-history'], undefined);
  assert.deepEqual(platform.permissions, { contents: 'read', actions: 'read' });
  const history = workflow('e2e-platform-flaky-history.yml');
  assert.equal(history.on.workflow_run.workflows[0], platform.name);
  assert.match(history.jobs['detect-suite-run'].if, /head_repository\.full_name == github\.repository/);
  assert.match(history.jobs['detect-suite-run'].if, /head_branch == 'master'/);
  assert.doesNotMatch(history.jobs['detect-suite-run'].if, /pull_request/);
  assert.equal(history.jobs['flaky-history'].permissions.contents, 'write');
  assert.match(history.jobs['flaky-history'].if, /detect-suite-run\.outputs\.suites-ran == 'true'/);
  assert.match(history.jobs['detect-suite-run'].steps[0].with.name, /e2e-platform-prebuilt/);
  const checkout = history.jobs['flaky-history'].steps[0];
  assert.equal(checkout.with.ref, '${{ github.event.workflow_run.head_sha }}');
  assert.match(history.jobs['flaky-history'].steps[1].run, /git rev-parse HEAD/);
});

// case: S-262.26
test('nightly pins installer and platform E2E to its triggering commit', () => {
  const nightly = workflow('nightly-user-journey.yml');
  assert.equal(nightly.jobs.installer.with.ref, '${{ github.sha }}');
  assert.equal(nightly.jobs['platform-e2e'].with['checkout-ref'], '${{ github.sha }}');
  const platform = workflow('e2e-platform.yml');
  assert.equal(platform.on.workflow_run, undefined,
    'dead Release Binaries workflow_run trigger must be removed');
  assert.deepEqual(platform.on.schedule, [{ cron: '0 */6 * * *' }],
    'platform E2E runs on a 6-hour schedule instead of the dead workflow_run trigger');
  assert.ok(nightly.jobs.report.needs.includes('platform-e2e'), 'the scheduled run remains fail-closed on platform E2E');
  assert.ok(nightly.jobs.report.needs.includes('platform-e2e'));
  const installer = workflow('reusable-installer-journey.yml');
  assert.equal(installer.jobs['kb-journey-gate'].uses, './.github/workflows/kb-journey-gate.yml');
  assert.equal(installer.jobs['kb-journey-live'].uses, './.github/workflows/kb-journey-live-gate.yml');
  assert.equal(installer.jobs['kb-journey-live'].with.require_secured, '${{ inputs.require_secured }}');
});
