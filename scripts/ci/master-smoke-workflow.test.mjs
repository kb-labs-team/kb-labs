import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { test } from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const workflow = (file) => load(readFileSync(join(root, '.github/workflows', file), 'utf8'));

// case: S-261.12
test('master smoke runs from nightly and on demand without replacing master CI', () => {
  const smoke = workflow('master-smoke.yml');
  const ci = workflow('ci.yml');

  assert.equal(smoke.on.push, undefined);
  assert.ok(Object.hasOwn(smoke.on, 'workflow_call'));
  assert.equal(smoke.on.workflow_call.inputs['checkout-ref'].required, true);
  assert.ok(Object.hasOwn(smoke.on, 'workflow_dispatch'));
  assert.equal(smoke.name, 'Master integration smoke');
  assert.equal(smoke.concurrency['cancel-in-progress'], false);
  assert.match(smoke.concurrency.group, /github\.run_id/);
  assert.equal(smoke.jobs.smoke.name, 'Integration smoke');
  assert.equal(smoke.jobs.smoke.if,
    "github.event_name != 'workflow_dispatch' || github.ref == 'refs/heads/master' || inputs.checkout-ref != ''");
  assert.equal(smoke.jobs.smoke.permissions.contents, 'read');
  assert.equal(smoke.jobs.smoke.steps.find((step) => step.uses?.startsWith('actions/checkout@')).with.ref,
    '${{ inputs.checkout-ref || github.sha }}');

  assert.equal(ci.name, 'CI');
  assert.deepEqual(ci.on.push.branches, ['master', 'rc/*', 'release/*']);
  assert.equal(ci.jobs.deps.if, undefined);
  assert.match(ci.jobs.checks.if, /workflow_dispatch/);
  assert.ok(!Object.values(ci.jobs).some((job) => (job.steps ?? []).some((step) => /e2e\/journey\/smoke\.sh/.test(step.run ?? ''))));
});

// case: S-261.12
test('master smoke pins checkout provenance and fails when the selected local journey fails', () => {
  const smoke = workflow('master-smoke.yml').jobs.smoke;
  const steps = smoke.steps;
  const sourceCheck = steps.find((step) => step.name === 'Verify exact source commit');
  const local = steps.find((step) => step.name === 'Run local installed smoke');
  const finalize = steps.find((step) => step.name === 'Record source and smoke results');
  const install = steps.find((step) => step.name === 'Install workspace dependencies');
  const build = steps.find((step) => step.name === 'Build full workspace');
  const candidate = steps.find((step) => step.name === 'Prepare installed candidate');
  const goreleaser = steps.findIndex((step) => step.uses === './.github/actions/install-goreleaser');

  assert.equal(sourceCheck.env.SOURCE_SHA, '${{ inputs.checkout-ref || github.sha }}');
  assert.match(sourceCheck.run, /\^\[0-9a-fA-F\]\{40\}\$/);
  assert.match(sourceCheck.run, /git rev-parse HEAD/);
  assert.equal(local.run, 'e2e/journey/smoke.sh local --no-build');
  assert.equal(local['continue-on-error'], true);
  assert.equal(finalize.if, 'always()');
  assert.equal(finalize.env.LOCAL_OUTCOME, '${{ steps.local.outcome }}');
  assert.match(finalize.run, /LOCAL_OUTCOME.*success/);
  assert.match(finalize.run, /SOURCE_SHA/);
  assert.equal(install.run, 'e2e/journey/install-workspace-dependencies.sh');
  assert.equal(build.run, './tools/kb-devkit/kb-devkit run build --no-cache');
  assert.equal(candidate.run, 'e2e/journey/prepare-candidate.sh');
  assert.ok(steps.findIndex((step) => step.name === 'Run journey static preflight') < steps.indexOf(install));
  assert.ok(steps.indexOf(install) < steps.indexOf(build));
  assert.ok(goreleaser > steps.indexOf(build));
  assert.ok(goreleaser < steps.indexOf(candidate));
  assert.ok(steps.indexOf(candidate) < steps.indexOf(local));
  assert.equal(local.env.KB_JOURNEY_REPORT_ROOT, '${{ runner.temp }}/master-smoke-reports');
  assert.match(steps.find((step) => step.name === 'Preserve local smoke evidence').run, /master-smoke-reports/);
  assert.ok(steps.some((step) => step.uses?.startsWith('actions/upload-artifact@') && step.if === 'always()'));

  const smokeScript = readFileSync(join(root, 'e2e/journey/smoke.sh'), 'utf8');
  assert.match(smokeScript, /KB_JOURNEY_CASES="PC-001\.2,PC-002\.3,PC-002\.8"/);
  assert.match(smokeScript, /KB_JOURNEY_ONLY="service-local:explore"/);
});
