import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import test from 'node:test';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const workflow = load(readFileSync(path.join(root, '.github/workflows/reusable-installer-journey.yml'), 'utf8'));
const liveGate = load(readFileSync(path.join(root, '.github/workflows/kb-journey-live-gate.yml'), 'utf8'));

test('reusable installer journey delegates validate/audit and live gate to Go kb-journey workflows', () => {
  assert.equal(workflow.jobs['kb-journey-gate'].uses, './.github/workflows/kb-journey-gate.yml');
  assert.equal(workflow.jobs['kb-journey-live'].uses, './.github/workflows/kb-journey-live-gate.yml');
  assert.equal(workflow.jobs['kb-journey-live'].with.mode, '${{ inputs.mode }}');
  assert.equal(workflow.jobs['kb-journey-live'].with.require_secured, '${{ inputs.require_secured }}');
  assert.equal(workflow.jobs['kb-journey-live'].with.candidate_artifact, '${{ inputs.candidate_artifact }}');
  assert.equal(workflow.jobs['kb-journey-live'].with.candidate_run_id, '${{ inputs.candidate_run_id }}');
  assert.equal(workflow.jobs['kb-journey-live'].with.marketplace_artifact, '${{ inputs.marketplace_artifact }}');
  assert.equal(workflow.jobs['kb-journey-live'].with.tier_filter, '${{ inputs.tier_filter }}');
  assert.equal(workflow.jobs['kb-journey-live'].with.shard_filter, '${{ inputs.shard_filter }}');
  assert.equal(workflow.jobs['kb-journey-live'].with.os_filter, '${{ inputs.os_filter }}');
  assert.equal(workflow.jobs['kb-journey-live'].with.require_release_green, '${{ inputs.require_release_green }}');
  assert.equal(workflow.on.workflow_call.inputs.shard_filter.default, 'all');
  assert.equal(workflow.on.workflow_call.inputs.os_filter.default, 'all');
  assert.equal(workflow.on.workflow_call.inputs.tier_filter.default, 'all');
});

test('kb-journey live gate enforces require_secured and dynamically discovers all runnable Go suites', () => {
  const matrixStep = liveGate.jobs.prepare.steps.find(step => step.id === 'matrix');
  assert.equal(liveGate.on.workflow_call.inputs.require_secured.type, 'boolean');
  assert.equal(matrixStep.env.REQUIRE_SECURED, '${{ inputs.require_secured || false }}');
  assert.match(matrixStep.run, /auth-secured/);

  const goSuitesStep = liveGate.jobs.go_suites.steps.find(step => step.name === 'Run registered Go suites and emit timing report');
  assert.match(goSuitesStep.run, /kb-journey" list-suites --exclude-harness --json/);

  for (const jobId of ['base_snapshot_macos', 'macos_shards', 'go_suites_macos']) {
    assert.match(liveGate.jobs[jobId].if, /needs\.prepare\.outputs\.mode == 'live'/, `${jobId} must run only in live mode`);
  }

  for (const jobId of ['linux_shards', 'macos_shards']) {
    const runStep = liveGate.jobs[jobId].steps.find(step => step.name === 'Run shard and emit timing report');
    assert.equal(runStep.env.KB_STUDIO_FIRST_TIER_JOURNEY, '1');
    assert.equal(runStep.env.KB_STUDIO_FRESH_HOST_JOURNEY, '1');
    assert.equal(runStep.env.KB_STUDIO_S393_JOURNEY, '1');
  }
});

test('reusable installer journey declares read-only permissions and keeps no legacy e2e/journey references', () => {
  assert.deepEqual(workflow.permissions, { contents: 'read', actions: 'read' });
  const raw = readFileSync(path.join(root, '.github/workflows/reusable-installer-journey.yml'), 'utf8');
  assert.doesNotMatch(raw, /e2e\/journey\//);
});

test('kb-journey-live-gate and all its callers grant actions:read for reusable workflow inheritance', () => {
  assert.equal(liveGate.permissions?.actions, 'read');
  const callers = [
    ['reusable-installer-journey.yml', 'kb-journey-live'],
    ['nightly-user-journey.yml', 'installer'],
    ['journey-batch.yml', 'kb-journey-live'],
    ['release-build-candidate.yml', 'live-journey-gate'],
  ];
  for (const [file, jobId] of callers) {
    const doc = load(readFileSync(path.join(root, '.github/workflows', file), 'utf8'));
    // GitHub reusable workflows inherit at most the caller's top-level grant; write satisfies read
    // (e.g. nightly-user-journey.yml also calls ci.yml whose prune-caches job requests actions: write).
    assert.ok(
      ['read', 'write'].includes(doc.permissions?.actions),
      `${file} top-level permissions must grant at least actions: read (got ${doc.permissions?.actions ?? 'none'})`,
    );
    const job = doc.jobs[jobId];
    assert.ok(job, `${file} must contain caller job ${jobId}`);
    assert.equal(job.permissions?.actions, 'read', `${file} caller job ${jobId} must include actions: read`);
  }
});
