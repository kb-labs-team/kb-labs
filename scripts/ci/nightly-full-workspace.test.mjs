import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { test } from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const workflow = (name) => load(readFileSync(join(root, '.github/workflows', name), 'utf8'));

// case: S-262.25
test('nightly full workspace workflow pins and verifies the triggering SHA', () => {
  const full = workflow('reusable-nightly-workspace.yml');
  assert.equal(full.on.workflow_call.inputs['checkout-ref'].required, true);
  const steps = full.jobs['full-workspace'].steps;
  assert.equal(steps.find((step) => step.name === 'Checkout tested source').with.ref, '${{ inputs.checkout-ref }}');
  assert.match(steps.find((step) => step.name === 'Verify source revision').run, /git rev-parse HEAD/);
  assert.match(steps.find((step) => step.name === 'Verify source revision').run, /test "\$actual" = "\$EXPECTED_SHA"/);
});

// case: S-262.25
test('nightly full workspace runs all required workspace gates explicitly', () => {
  const full = workflow('reusable-nightly-workspace.yml');
  const steps = full.jobs['full-workspace'].steps;
  const run = (name) => steps.find((step) => step.name === name)?.run ?? '';
  assert.match(run('Build full workspace'), /kb-devkit run build --no-cache/);
  assert.match(run('Run workspace lint'), /kb-devkit run lint --no-cache/);
  assert.match(run('Run workspace type-check'), /kb-devkit run type-check --no-cache/);
  assert.match(run('Run workspace unit tests'), /kb-devkit run test --no-cache/);
  assert.match(run('Run workspace CLI tests'), /kb-devkit run test:cli --no-cache/);
  assert.match(run('Run DevKit workspace checks'), /kb-devkit check/);
  assert.match(run('Run TypeScript coverage'), /pnpm coverage/);
});

// case: S-262.25
test('nightly report includes full workspace and both installer and platform outcomes', () => {
  const nightly = workflow('nightly-user-journey.yml');
  assert.equal(nightly.jobs['full-workspace'].with['checkout-ref'], '${{ github.sha }}');
  for (const [id, envName] of [['installer', 'INSTALLER_RESULT'], ['platform-e2e', 'PLATFORM_RESULT'], ['full-workspace', 'FULL_WORKSPACE_RESULT']]) {
    assert.ok(nightly.jobs.report.needs.includes(id));
    assert.ok(nightly.jobs.report.steps.some((step) => (step.env?.[envName] ?? '').includes(`needs.${id}.result`)));
  }
  const verdict = nightly.jobs.report.steps.find((step) => step.name === 'Fail when required capability checks failed');
  assert.match(verdict.run, /WORKSPACE_RESULT/);
  assert.match(verdict.run, /PLATFORM_RESULT/);
});
