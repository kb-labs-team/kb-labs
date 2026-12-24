import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import yaml from 'js-yaml';
import { platformFlowPolicies } from '../../../plugins/release/src/core/platform-flow-policy.mjs';
import { stripJsonComments } from '../../../tools/kb-create/scripts/platform-release-config.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const scriptPath = resolve(root, '.kb/workflows/scripts/resolve-candidate-gate.mjs');
const workflowPath = resolve(root, '.github/workflows/release-build-candidate.yml');

// case: S-375.6
test('candidate gate resolver keeps canary local and targets npmjs for stable', () => {
  for (const [channel, expected, targetName] of [['stable', 'true', 'npm'], ['canary', 'false', 'local']]) {
    const actual = execFileSync(process.execPath, [scriptPath, '--flow', 'platform', '--channel', channel], {
      cwd: root,
      encoding: 'utf8',
    }).trim();
    assert.equal(actual, `required=${expected}\ntarget=${targetName}\nregistry=${platformFlowPolicies.platform.deliveryTargets[targetName].registry}`);
    assert.equal(platformFlowPolicies.platform.gatePolicy[channel].policy === 'release-cases', expected === 'true');
    assert.equal(platformFlowPolicies.platform.deliveryTargets[targetName].kind, channel === 'stable' ? 'public' : 'test');
  }
});

test('candidate workflow gates stable builds and lets canary builds proceed when the gate is skipped', () => {
  const workflow = yaml.load(readFileSync(workflowPath, 'utf8'));
  assert.equal(workflow.jobs['resolve-gate-policy'].outputs.required, '${{ steps.policy.outputs.required }}');
  assert.equal(workflow.jobs['resolve-gate-policy'].outputs.target, '${{ steps.policy.outputs.target }}');
  assert.equal(workflow.jobs['journey-gate'].if, "needs.resolve-gate-policy.outputs.required == 'true'");
  assert.deepEqual(workflow.jobs.build.needs, ['resolve-gate-policy', 'journey-gate', 'unit-test-gate', 'platform-e2e-gate']);
  assert.equal(workflow.jobs['platform-e2e-gate'].uses, './.github/workflows/e2e-platform.yml');
  assert.equal(workflow.jobs['platform-e2e-gate'].with['checkout-ref'], '${{ inputs.commit_sha }}');
  assert.match(workflow.jobs.build.if, /needs\.platform-e2e-gate\.result == 'success'/);
  assert.match(workflow.jobs.build.if, /needs\.resolve-gate-policy\.outputs\.required != 'true' && needs\.journey-gate\.result == 'skipped'/);
  assert.match(workflow.jobs.build.if, /needs\.resolve-gate-policy\.outputs\.required == 'true' && needs\.journey-gate\.result == 'success'/);

  const deliveryWorkflow = yaml.load(readFileSync(resolve(root, '.github/workflows/release-deliver-candidate.yml'), 'utf8'));
  const targetResolution = deliveryWorkflow.jobs.deliver.steps.find(step => step.name === 'Resolve declared channel delivery target');
  const deliver = deliveryWorkflow.jobs.deliver.steps.find(step => step.name === 'Deliver exact candidate tarballs');
  assert.equal(targetResolution.id, 'delivery-target');
  assert.match(deliver.env.TARGET, /steps\.delivery-target\.outputs\.target/);
  assert.match(deliver.run, /--target "\$TARGET"/);
  const setupNode = deliveryWorkflow.jobs.deliver.steps.find(step => step.uses?.includes('actions/setup-node@'));
  assert.equal(setupNode.with['registry-url'], 'https://registry.npmjs.org');
  assert.equal(deliveryWorkflow.jobs.deliver.steps.find(step => step.name?.startsWith('Deliver Marketplace adapters')).env.TARGET_REGISTRY,
    '${{ steps.delivery-target.outputs.registry }}');
  const canaryRegistry = deliveryWorkflow.jobs.deliver.steps.find(step => step.name === 'Start clean canary registry at the policy target');
  assert.equal(canaryRegistry.if, "inputs.channel == 'canary'");
  assert.match(canaryRegistry.run, /--publish 127\.0\.0\.1:4873:4873/);
  assert.match(canaryRegistry.run, /\.kb\/verdaccio\/config\.yaml/);

  const buildTooling = deliveryWorkflow.jobs.deliver.steps.find(step => step.name === 'Build platform tooling');
  const workspaceConfig = JSON.parse(stripJsonComments(readFileSync(resolve(root, '.kb/kb.config.jsonc'), 'utf8')));
  const configuredAdapters = [...new Set(
    Object.values(workspaceConfig.platform?.adapters ?? {})
      .filter(Boolean)
      .map(value => String(value).replace(/^(@[^/]+\/[^/]+|[^/]+)\/.*$/, '$1')),
  )];
  assert.ok(configuredAdapters.length > 0, 'expected workspace adapters in .kb/kb.config.jsonc');
  for (const adapter of configuredAdapters) {
    assert.ok(buildTooling.run.includes(adapter),
      `Build platform tooling must build configured workspace adapter ${adapter}`);
  }
});
