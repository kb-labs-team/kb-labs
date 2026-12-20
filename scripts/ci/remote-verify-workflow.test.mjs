import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import test from 'node:test';
import { parseAffectedSelection } from './remote-verify-plan.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const profile = JSON.parse(readFileSync(new URL('./verification-profile.json', import.meta.url), 'utf8'));
const FIXTURE_BASE_SHA = 'f'.repeat(40);
const readYaml = (file) => load(readFileSync(path.join(root, file), 'utf8'));

test('project-scoped workflow lint registers the checkout in a job-local KB_HOME first', () => {
  const workflow = readYaml('.github/workflows/ci-pr.yml');
  const job = workflow.jobs['affected-cli-qa'];
  const run = job.steps.find((step) => step.name === 'Build CLI and validate QA cases').run;
  const configureIndex = run.indexOf('export KB_HOME="${RUNNER_TEMP}/kb-home"');
  const registerIndex = run.indexOf('pnpm kb project add "$GITHUB_WORKSPACE"');
  const lintIndex = run.indexOf('pnpm kb workflow lint');
  assert.ok(configureIndex >= 0 && registerIndex > configureIndex && lintIndex > registerIndex, 'temporary registry configuration and checkout registration run before workflow lint');
  assert.doesNotMatch(run, /GITHUB_ENV/, 'the project registry does not leak into later tests');
});
// case: S-262.30
test('working verify refs cancel older pushes while SHA-bound refs and reruns stay independent', () => {
  const workflow = readYaml('.github/workflows/remote-verify.yml');
  const rollingPush = [
    "github.event_name == 'push'", 'github.run_attempt == 1', '!github.event.deleted', '!inputs.profile',
    "startsWith(github.ref, 'refs/heads/verify/')", "!endsWith(github.ref, format('-{0}', github.sha))",
  ].join(' && ');
  assert.equal(workflow.concurrency?.group, `remote-verify-\${{ ${rollingPush} && github.ref || format('{0}-{1}', github.run_id, inputs.job_prefix) }}`);
  assert.equal(workflow.concurrency?.['cancel-in-progress'], `\${{ ${rollingPush} }}`);
  assert.deepEqual(workflow.on.push.branches, ['verify/**']);
});

// case: S-262.7
test('remote verification builds once and fans out independent and artifact-dependent test matrices', () => {
  const workflow = readYaml('.github/workflows/remote-verify.yml');
  const prepare = workflow.jobs.prepare;
  const build = workflow.jobs.build;
  const independent = workflow.jobs['independent-test-shards'];
  const dependent = workflow.jobs['build-dependent-test-shards'];
  const internalTools = workflow.jobs['internal-tool-test-shards'];
  const finalize = workflow.jobs.verdict;
  const prepareResultUpload = prepare.steps.find((step) => step.name === 'Upload prepare stage result');
  const aggregateStep = finalize.steps.find((step) => step.name === 'Aggregate commit-bound verdict');
  const prepareSteps = prepare.steps;
  const buildSteps = build.steps;
  const independentSteps = independent.steps;
  const dependentSteps = dependent.steps;
  const dependentResultUpload = dependentSteps.find((step) => step.name === 'Upload build-dependent test result');

  assert.ok(prepare.steps.some((step) => step.run === 'node scripts/ci/run-remote-prepare.mjs'));
  assert.equal(prepare.env.REMOTE_BASE_REF, "${{ github.event_name == 'push' && format('origin/{0}', github.event.repository.default_branch) || '' }}");
  assert.equal(prepare.env.REMOTE_TARGET_SHA, '${{ inputs.target_sha || github.sha }}');
  assert.equal(workflow.on.workflow_dispatch.inputs.base_ref, undefined);
  assert.equal(workflow.on.workflow_call.inputs.base_ref, undefined);
  assert.equal(prepareResultUpload.if, 'always()');
  assert.equal(prepareResultUpload.with.name, 'remote-result-prepare');
  assert.equal(prepareResultUpload.with.path, 'stage-result-prepare.json');
  assert.equal(aggregateStep.env.PREPARE_JOB_RESULT, '${{ needs.prepare.result }}');
  assert.equal(build.needs, 'prepare');
  assert.equal(independent.needs, 'prepare');
  assert.equal(independent.strategy.matrix, '${{ fromJSON(needs.prepare.outputs.independent_matrix) }}');
  assert.equal(dependent.needs, 'build');
  assert.equal(internalTools.needs, 'prepare');
  assert.equal(internalTools['continue-on-error'], true);
  assert.equal(internalTools.strategy.matrix, '${{ fromJSON(needs.prepare.outputs.internal_tool_matrix) }}');
  assert.equal(internalTools.steps.find((step) => step.uses?.startsWith('actions/checkout@')).with.ref, '${{ inputs.target_sha || github.sha }}');
  assert.equal(internalTools['timeout-minutes'], '${{ fromJSON(needs.prepare.outputs.shard_timeout_minutes) }}');
  assert.equal(dependent.strategy.matrix, '${{ fromJSON(needs.build.outputs.build_dependent_matrix) }}');
  assert.equal(dependentSteps.find((step) => step.name === 'Run build-dependent test').env.REMOTE_STAGE_RESULT, 'stage-result-dependent-${{ matrix.stage }}-${{ matrix.shard || strategy.job-index }}.json');
  assert.equal(dependentResultUpload.with.name, 'remote-result-dependent-${{ matrix.stage }}-${{ matrix.shard || strategy.job-index }}');
  assert.equal(dependentResultUpload.with.path, 'stage-result-dependent-${{ matrix.stage }}-${{ matrix.shard || strategy.job-index }}.json');
  assert.equal(independent.strategy['fail-fast'], "${{ inputs.profile != 'candidate' }}");
  assert.equal(dependent.strategy['fail-fast'], "${{ inputs.profile != 'candidate' }}");
  assert.equal(independent.strategy['max-parallel'], '${{ fromJSON(needs.prepare.outputs.max_parallel) }}');
  assert.equal(dependent.strategy['max-parallel'], '${{ fromJSON(needs.build.outputs.max_parallel) }}');
  assert.equal(build.outputs.build_dependent_matrix, '${{ needs.prepare.outputs.build_dependent_matrix }}');
  assert.equal(prepare.outputs.selected_package_count, '${{ steps.plan.outputs.selected_package_count }}');
  assert.equal(prepare.outputs.build_packages, '${{ steps.plan.outputs.build_packages }}');
  assert.equal(prepare.outputs.build_package_count, '${{ steps.plan.outputs.build_package_count }}');
  assert.equal(prepare.outputs.internal_tool_matrix, '${{ steps.plan.outputs.internal_tool_matrix }}');
  assert.equal(prepare.outputs.internal_tool_packages, '${{ steps.plan.outputs.internal_tool_packages }}');
  assert.equal(prepare.outputs.shard_timeout_minutes, '${{ steps.plan.outputs.shard_timeout_minutes }}');
  assert.equal(build.outputs.shard_timeout_minutes, '${{ needs.prepare.outputs.shard_timeout_minutes }}');
  assert.equal(independent['timeout-minutes'], '${{ fromJSON(needs.prepare.outputs.shard_timeout_minutes) }}');
  assert.equal(dependent['timeout-minutes'], '${{ fromJSON(needs.build.outputs.shard_timeout_minutes) }}');
  assert.equal(build.outputs.selected_package_count, '${{ needs.prepare.outputs.selected_package_count }}');
  assert.equal(build.outputs.build_package_count, '${{ needs.prepare.outputs.build_package_count }}');
  assert.equal(independent.env.REMOTE_SELECTED_PACKAGE_COUNT, '${{ needs.prepare.outputs.selected_package_count }}');
  assert.equal(dependent.env.REMOTE_SELECTED_PACKAGE_COUNT, '${{ needs.build.outputs.selected_package_count }}');
  assert.equal(aggregateStep.env.REMOTE_SELECTED_PACKAGE_COUNT, "${{ needs.prepare.outputs.selected_package_count || '0' }}");
  const buildRun = buildSteps.find((step) => step.name === 'Build selected workspace packages once');
  assert.equal(buildRun.env.REMOTE_STAGE, '${{ needs.prepare.outputs.build_stage }}');
  assert.equal(buildRun.env.AFFECTED_PACKAGES, '${{ needs.prepare.outputs.build_packages }}');
  assert.equal(buildRun.env.REMOTE_SELECTED_PACKAGE_COUNT, '${{ needs.prepare.outputs.build_package_count }}');
  assert.equal(buildRun.env.REMOTE_RESOURCE_SAMPLES, 'stage-resource-samples.jsonl');
  assert.ok(!prepareSteps.some((step) => step.name === 'Install workspace dependencies'));
  assert.ok(buildSteps.some((step) => step.uses === './.github/actions/devkit-cas'));
  assert.ok(independentSteps.some((step) => step.uses === './.github/actions/devkit-cas'));
  assert.ok(dependentSteps.some((step) => step.uses === './.github/actions/devkit-cas'));
  assert.ok(independentSteps.some((step) => step.uses?.startsWith('actions/download-artifact@')));
  assert.ok(dependentSteps.some((step) => step.uses?.startsWith('actions/download-artifact@')));
  assert.ok(dependentSteps.some((step) => step.run === 'tar xf workspace-dist.tar'));
  assert.ok(buildSteps.some((step) => step.uses?.startsWith('actions/upload-artifact@')));
  const resourceUpload = buildSteps.find((step) => step.name === 'Upload build result and resource evidence');
  assert.equal(resourceUpload.if, 'always()');
  assert.equal(resourceUpload.with.path, 'stage-result-build.json\nstage-resource-samples.jsonl\n');
  assert.equal(aggregateStep.env.BUILD_JOB_RESULT, '${{ needs.build.result }}');
  assert.equal(aggregateStep.env.BUILD_RESOURCE_SAMPLES, 'remote-results/stage-resource-samples.jsonl');
  assert.equal(aggregateStep.env.GH_TOKEN, '${{ github.token }}');
  assert.ok(finalize.needs.includes('independent-test-shards'));
  assert.ok(finalize.needs.includes('build-dependent-test-shards'));
  assert.ok(finalize.needs.includes('internal-tool-test-shards'));
  assert.equal(aggregateStep.env.REMOTE_INTERNAL_TOOL_MATRIX, '${{ needs.prepare.outputs.internal_tool_matrix }}');
  assert.equal(buildSteps.filter((step) => step.name === 'Build selected workspace packages once').length, 1);
});

// case: S-262.15
test('candidate PR label runs full verification for the exact head without secrets or write permissions', () => {
  const pr = readYaml('.github/workflows/ci-pr.yml');
  const remote = readYaml('.github/workflows/remote-verify.yml');
  const release = readYaml('.github/workflows/release-build-candidate.yml');
  const candidate = pr.jobs['candidate-verification'];
  assert.deepEqual(pr.on.pull_request.types, ['opened', 'synchronize', 'reopened', 'labeled', 'unlabeled']);
  assert.equal(pr.concurrency['cancel-in-progress'], true);
  assert.equal(pr.concurrency.group, 'ci-pr-${{ github.event.pull_request.number || github.sha }}');
  assert.equal(candidate.if, "contains(github.event.pull_request.labels.*.name, 'candidate')");
  assert.equal(candidate.needs, undefined);
  assert.equal(candidate.name, 'Full candidate verification (${{ github.event.pull_request.head.sha }})');
  assert.equal(candidate.uses, './.github/workflows/remote-verify.yml');
  assert.equal(candidate.with.profile, 'candidate');
  assert.equal(candidate.with.target_sha, '${{ github.event.pull_request.head.sha }}');
  assert.equal(candidate.with.job_prefix, 'Full candidate verification (${{ github.event.pull_request.head.sha }}) / ');
  assert.deepEqual(candidate.permissions, { contents: 'read', actions: 'read', checks: 'read' });
  assert.equal(Object.hasOwn(candidate, 'secrets'), false);
  assert.ok(!Object.values(pr.jobs).some((job) => job.permissions?.contents === 'write' && job.uses === './.github/workflows/remote-verify.yml'));

  const internalCheckout = remote.jobs['internal-tool-test-shards'].steps.find((step) => step.uses?.startsWith('actions/checkout@'));
  assert.equal(internalCheckout.with.ref, '${{ inputs.target_sha || github.sha }}');
  for (const job of Object.values(remote.jobs)) {
    for (const step of job.steps ?? []) {
      if (step.uses?.startsWith('actions/checkout@')) assert.equal(step.with.ref, '${{ inputs.target_sha || github.sha }}');
    }
  }
  assert.equal(Object.hasOwn(remote.on, 'schedule'), false);
  assert.ok(Object.values(remote.jobs).every((job) => job.permissions?.contents !== 'write'));
  const cleanup = readYaml('.github/workflows/sweep-verify-refs.yml');
  assert.ok(Object.hasOwn(cleanup.on, 'schedule'));
  assert.equal(cleanup.permissions.contents, 'read');
  assert.equal(cleanup.jobs['sweep-verify-refs'].permissions.contents, 'write');
  assert.equal(remote.on.workflow_call.inputs.job_prefix.required, false);
  assert.equal(remote.on.workflow_call.inputs.job_prefix.default, '');
  assert.equal(release.jobs['unit-test-gate'].uses, './.github/workflows/remote-verify.yml');
  assert.equal(release.jobs['unit-test-gate'].name, 'Workspace unit verification');
  assert.equal(release.jobs['unit-test-gate'].with.job_prefix, 'Workspace unit verification / ');
  const workflowDir = path.join(root, '.github/workflows');
  const remoteCallers = readdirSync(workflowDir).filter((file) => file.endsWith('.yml')).flatMap((file) => {
    const workflow = readYaml(path.join('.github/workflows', file));
    return Object.entries(workflow.jobs ?? {}).filter(([, job]) => job.uses === './.github/workflows/remote-verify.yml')
      .map(([jobId, job]) => ({ caller: `${file}#${jobId}`, prefix: job.with?.job_prefix }));
  }).sort((a, b) => a.caller.localeCompare(b.caller));
  assert.deepEqual(remoteCallers, [
    { caller: 'ci-pr.yml#candidate-verification', prefix: 'Full candidate verification (${{ github.event.pull_request.head.sha }}) / ' },
    { caller: 'release-build-candidate.yml#unit-test-gate', prefix: 'Workspace unit verification / ' },
  ]);
});

test('journey batch and candidate route builds through the same runner entry', () => {
  const batch = readYaml('.github/workflows/journey-batch.yml');
  const candidate = readYaml('.github/workflows/remote-verify.yml');
  const batchBuild = batch.jobs.producer.steps.find((step) => step.name === 'Produce shared build and candidate');
  const batchSteps = batch.jobs.producer.steps;
  const batchCas = batchSteps.find((step) => step.id === 'devkit-cas');
  const candidateBuild = candidate.jobs.build.steps.find((step) => step.name === 'Build selected workspace packages once');
  assert.equal(batch.jobs.producer.env.KB_DEVKIT_BASE_REF, "${{ format('origin/{0}', github.event.repository.default_branch) }}");
  assert.equal(batchBuild.run, 'node scripts/ci/run-remote-stage.mjs --journey-batch-prepare "$BATCH_PRODUCER_OUTPUT" "$BATCH_BASELINE"');
  assert.ok(batchSteps.indexOf(batchCas) < batchSteps.indexOf(batchBuild), 'restore the shared DevKit CAS before the batch build');
  assert.equal(batchCas.uses, './.github/actions/devkit-cas');
  assert.equal(batchCas.with.namespace, 'journey');
  assert.ok(batchCas.with.mode.includes("'off'"), 'manual master batch runs must not write into the trusted namespace');
  assert.ok(batchCas.with.mode.includes("'read-write'"));
  assert.equal(batchBuild.env.DEVKIT_CACHE_HIT, '${{ steps.devkit-cas.outputs.cache-hit }}');
  assert.equal(batchBuild.env.DEVKIT_CACHE_MODE, '${{ steps.devkit-cas.outputs.cache-mode }}');
  assert.equal(batchBuild.env.DEVKIT_CACHE_STORE_PATH, '${{ steps.devkit-cas.outputs.store-path }}');
  assert.equal(candidateBuild.run, 'node scripts/ci/run-remote-stage.mjs');
});

// case: S-262.7
test('remote verification reuses the existing lockfile, Go module, and kb-devkit CAS cache owners', () => {
  const workflow = readYaml('.github/workflows/remote-verify.yml');
  const steps = workflow.jobs.prepare.steps;
  const nodeSetup = steps.find((step) => step.uses?.startsWith('actions/setup-node@'));
  const goSetup = steps.find((step) => step.uses?.startsWith('actions/setup-go@'));
  const cas = readYaml('.github/actions/devkit-cas/action.yml');
  const cacheSteps = cas.runs.steps;
  const cacheWriter = cacheSteps.find((step) => step.uses === 'actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9');
  const cacheReader = cacheSteps.find((step) => step.uses === 'actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9');
  const profile = JSON.parse(readFileSync(path.join(root, 'scripts/ci/verification-profile.json'), 'utf8'));

  assert.equal(nodeSetup.with.cache, 'pnpm');
  assert.equal(goSetup.with['cache-dependency-path'], 'tools/kb-create/go.sum');
  assert.equal(cacheWriter.with.path.trim(), '${{ steps.resolve-store.outputs.path }}/objects\n${{ steps.resolve-store.outputs.path }}/tasks');
  assert.match(cacheWriter.with.key, /\$\{\{ steps\.resolve-store\.outputs\.sha \}\}/);
  const toolchain = cas.runs.steps.find((step) => step.name === 'Identify cache toolchain partition');
  assert.equal(toolchain.id, 'toolchain');
  assert.match(toolchain.run, /node --version/);
  assert.match(toolchain.run, /go version/);
  assert.match(cacheWriter.with.key, /runner\.arch/);
  assert.match(cacheWriter.with.key, /steps\.toolchain\.outputs\.partition/);
  assert.match(cacheWriter.with.key, /inputs\.namespace/);
  assert.doesNotMatch(cacheWriter.with.key, /hashFiles\(/);
  const expectedRestoreKeys = [
    'devkit-cas-${{ runner.os }}-${{ runner.arch }}-${{ steps.toolchain.outputs.partition }}-${{ inputs.namespace }}-',
    "${{ inputs.restore-trusted-master == 'true' && format('devkit-cas-{0}-{1}-{2}-trusted-master-build-only-v1-', runner.os, runner.arch, steps.toolchain.outputs.partition) || '' }}",
  ].join('\n');
  assert.equal(cacheWriter.with['restore-keys'].trim(), expectedRestoreKeys);
  assert.equal(cacheReader.with.key, cacheWriter.with.key);
  assert.equal(cacheReader.with['restore-keys'], cacheWriter.with['restore-keys']);
  assert.equal(cacheSteps.find((step) => step.id === 'restore-only').if, "inputs.mode == 'read-only'");
  assert.equal(cacheWriter.if, "inputs.mode == 'read-write'");
  assert.ok(cacheSteps.find((step) => step.name === 'Validate cache mode and namespace trust').run.includes('WORKFLOW_NAME'));
  assert.equal(cas.outputs['cache-hit'].value, '${{ steps.restore-write.outputs.cache-hit || steps.restore-only.outputs.cache-hit }}');
  assert.equal(cas.outputs['store-path'].value, '${{ steps.resolve-store.outputs.path }}');
  assert.equal(cas.outputs['cache-mode'].value, '${{ inputs.mode }}');
  assert.equal(cas.outputs['checkout-sha'].value, '${{ steps.resolve-store.outputs.sha }}');
  assert.equal(cas.inputs['restore-trusted-master'].default, 'true');
  assert.ok(cas.runs.steps.some((step) => step.id === 'resolve-store' && step.run.includes('resolve-shared-root.sh')));
  const buildCache = workflow.jobs.build.steps.find((step) => step.uses === './.github/actions/devkit-cas');
  const shardCacheSteps = [
    ...workflow.jobs['independent-test-shards'].steps,
    ...workflow.jobs['build-dependent-test-shards'].steps,
    ...workflow.jobs['internal-tool-test-shards'].steps,
  ].filter((step) => step.uses === './.github/actions/devkit-cas');
  assert.equal(shardCacheSteps.length, 3);
  assert.equal(buildCache.with.namespace, 'verify');
  assert.ok(buildCache.with.mode.includes("'read-write'"));
  assert.ok(shardCacheSteps.every((step) => step.with.namespace === 'verify'));
  assert.ok(shardCacheSteps.every((step) => step.with.mode.includes("'read-only'")), 'test shards may restore but must not save the shared immutable key');
  for (const step of [buildCache, ...shardCacheSteps]) {
    assert.ok(step.with.mode.includes("'off'"), 'candidate and master stream runs must not use the fast CAS namespace');
  }
  assert.ok(profile.buildDependentTestStages.candidate.includes('journey-unit-suite'));
  assert.ok(!profile.buildDependentTestStages.stream.includes('journey-unit-suite'));

  const reusableBuild = readYaml('.github/workflows/reusable-e2e-platform-build.yml');
  const reusableSteps = reusableBuild.jobs.build.steps;
  assert.equal(reusableSteps.find((step) => step.name === 'Restore kb-devkit build cache').id, 'devkit-cas');
  assert.match(reusableSteps.find((step) => step.name === 'Emit bundle metrics').run, /steps\.devkit-cas\.outputs\.store-path/);
});

test('trusted master cache seed is master-only, builds through shared CAS, and allows only remote CAS secrets', () => {
  const workflow = readYaml('.github/workflows/devkit-cas-seed.yml');
  const seed = workflow.jobs.seed;
  const steps = seed.steps;
  const cas = steps.find((step) => step.id === 'devkit-cas');
  const build = steps.find((step) => step.name === 'Build default master tasks into the CAS');

  assert.ok(Object.hasOwn(workflow.on, 'workflow_dispatch'));
  assert.deepEqual(workflow.on.push.branches, ['master']);
  assert.equal(seed.if, "github.ref == 'refs/heads/master'");
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.ok(steps.indexOf(cas) < steps.indexOf(build));
  assert.equal(cas.uses, './.github/actions/devkit-cas');
  assert.equal(cas.with.namespace, 'trusted-master-build-only-v1');
  assert.equal(cas.with.mode, "${{ inputs.cold_remote_seed == true && 'off' || 'read-write' }}");
  assert.equal(build.env.DEVKIT_CAS_STORE_PATH, '${{ steps.devkit-cas.outputs.store-path }}');
  assert.match(build.run, /kb-devkit" run build --json/);
  const allowedSecrets = new Set([
    'KB_DEVKIT_REMOTE_CACHE_ENDPOINT',
    'KB_DEVKIT_REMOTE_CACHE_BUCKET',
    'KB_DEVKIT_REMOTE_CACHE_REGION',
    'KB_DEVKIT_REMOTE_CACHE_ACCESS_KEY',
    'KB_DEVKIT_REMOTE_CACHE_SECRET_KEY',
  ]);
  const secretRefs = [...JSON.stringify(workflow).matchAll(/\$\{\{\s*secrets\.([A-Za-z0-9_]+)\s*\}\}/g)].map((m) => m[1]);
  for (const name of secretRefs) {
    assert.ok(allowedSecrets.has(name), `unexpected secret reference in devkit-cas-seed.yml: ${name}`);
  }
  const otherSteps = steps.filter((step) => step !== build);
  assert.doesNotMatch(JSON.stringify(otherSteps), /\$\{\{\s*secrets\./);
  const toolchain = steps.find((step) => step.uses === 'actions/setup-node@820762786026740c76f36085b0efc47a31fe5020');
  const go = steps.find((step) => step.uses === 'actions/setup-go@b7ad1dad31e06c5925ef5d2fc7ad053ef454303e');
  assert.equal(toolchain.with['node-version'], 24);
  assert.equal(go.with['go-version'], '1.26.12');
  const filter = steps.find((step) => step.name === 'Retain build-only trusted cache entries');
  assert.match(filter.run, /devkit-cas-build-only\.mjs/);
  assert.equal(filter.env.DEVKIT_CAS_STORE_PATH, '${{ steps.devkit-cas.outputs.store-path }}');
  assert.ok(steps.indexOf(filter) > steps.indexOf(build), 'trusted cache must be pruned after build manifests are produced');
  assert.match(readFileSync(path.join(root, 'scripts/ci/devkit-cas-build-only.mjs'), 'utf8'), /new Set\(\['build', 'docs:generate'\]\)/);

  const devkitConfig = load(readFileSync(path.join(root, 'devkit.yaml'), 'utf8'));
  const goBuildTask = devkitConfig.tasks.build.find((definition) => definition.categories.includes('go-binary'));
  assert.equal(goBuildTask.cache, false, 'make build embeds VCS version, commit, and date not present in the input fingerprint');

  const authoritativeE2E = readYaml('.github/workflows/e2e-platform.yml');
  const authoritativeBuild = authoritativeE2E.jobs.prepare;
  assert.match(authoritativeBuild.with['cache-mode'], /workflow_call.*read-write.*off/);
  assert.equal(authoritativeBuild.with['cache-mode'], "${{ github.event_name == 'workflow_call' && inputs.checkout-ref == '' && 'read-write' || 'off' }}");
});

test('CAS roles isolate the sole master writer from concurrent fast-lane jobs', () => {
  const remote = readYaml('.github/workflows/remote-verify.yml');
  const writer = remote.jobs.build.steps.find((step) => step.uses === './.github/actions/devkit-cas');
  const readers = [
    ...remote.jobs['independent-test-shards'].steps,
    ...remote.jobs['build-dependent-test-shards'].steps,
    ...remote.jobs['internal-tool-test-shards'].steps,
  ].filter((step) => step.uses === './.github/actions/devkit-cas');
  const seed = readYaml('.github/workflows/devkit-cas-seed.yml').jobs.seed.steps.find((step) => step.id === 'devkit-cas');
  const batch = readYaml('.github/workflows/journey-batch.yml').jobs.producer.steps.find((step) => step.id === 'devkit-cas');
  const action = readYaml('.github/actions/devkit-cas/action.yml');
  const guard = action.runs.steps.find((step) => step.name === 'Validate cache mode and namespace trust');

  assert.equal(writer.with.namespace, 'verify');
  assert.ok(writer.with.mode.includes("'read-write'"));
  assert.equal(readers.length, 3);
  assert.ok(readers.every((step) => step.with.namespace === 'verify' && step.with.mode.includes("'read-only'")));
  assert.equal(seed.with.namespace, 'trusted-master-build-only-v1');
  assert.equal(batch.with.namespace, 'journey');
  assert.equal(action.inputs.namespace.required, true);
  assert.equal(action.inputs['restore-trusted-master'].default, 'true');
  assert.equal(action.runs.steps.find((step) => step.id === 'restore-only').uses, 'actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9');
  assert.match(guard.run, /refs\/heads\/master/);
  assert.match(guard.run, /workflow_dispatch/);
  assert.match(guard.run, /trusted-master-build-only-v1/);
  assert.match(guard.run, /Seed DevKit CAS from trusted master/);
});

test('remote CAS readers are single-producer, Tier-2 behind GitHub Actions CAS, strictly ro, and allow only the 5 secrets', () => {
  const allowedRemoteSecrets = new Set([
    'KB_DEVKIT_REMOTE_CACHE_ENDPOINT',
    'KB_DEVKIT_REMOTE_CACHE_BUCKET',
    'KB_DEVKIT_REMOTE_CACHE_REGION',
    'KB_DEVKIT_REMOTE_CACHE_ACCESS_KEY',
    'KB_DEVKIT_REMOTE_CACHE_SECRET_KEY',
  ]);
  const expectedSecretExpr = (name) => `\${{ secrets.${name} }}`;

  const workflowDir = path.join(root, '.github/workflows');
  const actionDir = path.join(root, '.github/actions');
  const files = [
    ...readdirSync(workflowDir).filter((f) => f.endsWith('.yml') || f.endsWith('.yaml')).map((f) => path.join('.github/workflows', f)),
    ...readdirSync(actionDir).flatMap((d) => ['action.yml', 'action.yaml'].map((f) => path.join('.github/actions', d, f))),
  ].filter((rel) => {
    try { readFileSync(path.join(root, rel), 'utf8'); return true; } catch { return false; }
  });

  const rwLocations = [];
  const readerLocations = [];
  for (const rel of files) {
    const raw = readFileSync(path.join(root, rel), 'utf8');
    if (!raw.includes('KB_DEVKIT_REMOTE_CACHE_')) continue;
    const doc = load(raw);
    assert.doesNotMatch(raw, /secrets:\s*inherit/, `${rel} must not use secrets: inherit`);

    // Every remote cache secret reference must be in the 5-secret allowlist.
    for (const match of raw.matchAll(/secrets\.(KB_DEVKIT_REMOTE_CACHE_[A-Za-z0-9_]+)/g)) {
      assert.ok(allowedRemoteSecrets.has(match[1]), `unexpected remote cache secret ${match[1]} in ${rel}`);
    }
    // Every workflow_call secrets declaration for remote cache must be optional and allowlisted.
    const declaredSecrets = doc?.on?.workflow_call?.secrets;
    if (declaredSecrets) {
      for (const [name, spec] of Object.entries(declaredSecrets)) {
        if (name.startsWith('KB_DEVKIT_REMOTE_CACHE_')) {
          assert.ok(allowedRemoteSecrets.has(name), `unexpected declared secret ${name} in ${rel}`);
          assert.equal(spec?.required, false, `remote cache secret ${name} in ${rel} must be optional`);
        }
      }
    }

    for (const [jobId, job] of Object.entries(doc?.jobs ?? {})) {
      const hasRemoteInJob = JSON.stringify(job).includes('KB_DEVKIT_REMOTE_CACHE_');
      if (hasRemoteInJob) {
        assert.equal(job.strategy?.matrix, undefined, `${rel}#${jobId} is a matrix/shard job and must not reference KB_DEVKIT_REMOTE_CACHE_*`);
      }

      const casStep = (job.steps ?? []).find((s) => s.uses === './.github/actions/devkit-cas');
      for (const step of job.steps ?? []) {
        const mode = step.env?.KB_DEVKIT_REMOTE_CACHE_MODE;
        if (mode === undefined) continue;
        const loc = `${rel}#${jobId}/${step.name ?? step.id ?? 'step'}`;
        if (mode === 'rw') {
          rwLocations.push(loc);
          assert.equal(job.if, "github.ref == 'refs/heads/master'", `${loc} rw writer must be master-only`);
        } else {
          assert.ok(casStep?.id, `${loc} must have a preceding Tier-1 devkit-cas step with an id`);
          assert.ok((job.steps ?? []).indexOf(casStep) < (job.steps ?? []).indexOf(step), `${loc} must run after Tier-1 devkit-cas`);
          assert.equal(
            mode,
            `\${{ steps.${casStep.id}.outputs.cache-mode != 'off' && 'ro' || 'off' }}`,
            `${loc} must gate remote cache strictly on Tier-1 cache-mode != 'off' (ro or off, never rw)`,
          );
          for (const secretName of allowedRemoteSecrets) {
            assert.equal(step.env[secretName], expectedSecretExpr(secretName), `${loc} must wire ${secretName}`);
          }
          readerLocations.push(loc);
        }
      }
    }
  }

  assert.deepEqual(rwLocations, ['.github/workflows/devkit-cas-seed.yml#seed/Build default master tasks into the CAS']);
  assert.deepEqual(readerLocations.sort(), [
    '.github/workflows/ci-pr.yml#build/Build (affected dependency closure)',
    '.github/workflows/journey-batch.yml#producer/Produce shared build and candidate',
    '.github/workflows/remote-verify.yml#build/Build selected workspace packages once',
    '.github/workflows/reusable-e2e-platform-build.yml#build/Build all packages (topological order)',
  ]);

  // Fanned-out / shard workflows and downstream jobs must never reference remote CAS.
  for (const rel of [
    '.github/workflows/reusable-e2e-docker.yml',
    '.github/workflows/reusable-e2e-playwright.yml',
  ]) {
    assert.doesNotMatch(readFileSync(path.join(root, rel), 'utf8'), /KB_DEVKIT_REMOTE_CACHE_/, `${rel} must not reference remote CAS`);
  }
  const ciPr = readYaml('.github/workflows/ci-pr.yml');
  for (const jobId of ['warm-build', 'advisory-checks', 'affected-tests', 'affected-cli-qa']) {
    assert.doesNotMatch(JSON.stringify(ciPr.jobs[jobId]), /KB_DEVKIT_REMOTE_CACHE_/, `ci-pr.yml#${jobId} must not reference remote CAS`);
  }
  const remoteVerify = readYaml('.github/workflows/remote-verify.yml');
  for (const jobId of ['independent-test-shards', 'build-dependent-test-shards', 'internal-tool-test-shards']) {
    assert.doesNotMatch(JSON.stringify(remoteVerify.jobs[jobId]), /KB_DEVKIT_REMOTE_CACHE_/, `remote-verify.yml#${jobId} must not reference remote CAS`);
  }
  const e2ePlatform = readYaml('.github/workflows/e2e-platform.yml');
  for (const jobId of ['e2e', 'e2e-mcp', 'e2e-auth', 'e2e-oauth']) {
    assert.equal(Object.hasOwn(e2ePlatform.jobs[jobId], 'secrets'), false, `e2e-platform.yml#${jobId} shard must not pass remote cache secrets`);
  }

  // Authoritative and candidate callers must never forward remote cache secrets.
  for (const jobId of ['candidate-verification', 'affected-e2e-prepare', 'affected-e2e-docker', 'affected-e2e-auth', 'affected-e2e-oauth']) {
    assert.equal(Object.hasOwn(ciPr.jobs[jobId], 'secrets'), false, `ci-pr.yml#${jobId} must not pass secrets`);
  }
  const release = readYaml('.github/workflows/release-build-candidate.yml');
  for (const jobId of ['unit-test-gate', 'platform-e2e-gate']) {
    assert.equal(Object.hasOwn(release.jobs[jobId], 'secrets'), false, `release-build-candidate.yml#${jobId} must not pass secrets`);
  }
  const e2eAffected = readYaml('.github/workflows/e2e-affected.yml');
  for (const jobId of ['prepare', 'docker-e2e', 'auth-e2e', 'oauth-e2e']) {
    assert.equal(Object.hasOwn(e2eAffected.jobs[jobId], 'secrets'), false, `e2e-affected.yml#${jobId} must not pass secrets`);
  }
  assert.doesNotMatch(readFileSync(path.join(root, '.github/actions/release-build-preflight/action.yml'), 'utf8'), /KB_DEVKIT_REMOTE_CACHE_/);
  assert.doesNotMatch(readFileSync(path.join(root, '.github/workflows/release-build-candidate.yml'), 'utf8'), /KB_DEVKIT_REMOTE_CACHE_/);
});

test('DevKit CAS cache path follows the repository shared store and isolates nested fixtures', () => {
  const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), 'kb-devkit-cas-path-'));
  try {
    const repository = path.join(temporaryRoot, 'repository');
    mkdirSync(repository);
    execFileSync('git', ['init', '--quiet', repository]);
    execFileSync('git', ['-C', repository, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'fixture']);
    const output = path.join(temporaryRoot, 'github-output');
    execFileSync('bash', [path.join(root, '.github/actions/devkit-cas/resolve-shared-root.sh'), repository, output]);
    const outputLines = readFileSync(output, 'utf8').trim().split('\n');
    const checkoutSha = execFileSync('git', ['-C', repository, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    assert.equal(outputLines[0], `path=${path.join(realpathSync(repository), '.git', 'kb-devkit')}`);
    assert.equal(outputLines[1], `sha=${checkoutSha}`);

    const linkedWorktree = path.join(temporaryRoot, 'linked-worktree');
    execFileSync('git', ['-C', repository, 'worktree', 'add', '--detach', linkedWorktree, checkoutSha]);
    writeFileSync(output, '');
    execFileSync('bash', [path.join(root, '.github/actions/devkit-cas/resolve-shared-root.sh'), linkedWorktree, output]);
    const linkedOutput = readFileSync(output, 'utf8').trim().split('\n');
    assert.equal(linkedOutput[0], `path=${path.join(realpathSync(repository), '.git', 'kb-devkit')}`);
    assert.equal(linkedOutput[1], `sha=${checkoutSha}`);

    const nested = path.join(repository, 'e2e', 'fixture');
    mkdirSync(nested, { recursive: true });
    writeFileSync(output, '');
    execFileSync('bash', [path.join(root, '.github/actions/devkit-cas/resolve-shared-root.sh'), nested, output]);
    const nestedOutput = readFileSync(output, 'utf8').trim().split('\n');
    assert.equal(nestedOutput[0], `path=${path.join(realpathSync(nested), '.kb', 'devkit', 'shared')}`);
    assert.equal(nestedOutput[1], `sha=${checkoutSha}`);
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

// case: S-262.7
test('candidate producer-to-plan uses real workspace selection and keeps shipped package families', () => {
  const workflow = readYaml('.github/workflows/remote-verify.yml');
  const prepare = workflow.jobs.prepare;
  const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), 'remote-selection-workspace-'));
  const home = path.join(temporaryRoot, 'home');
  const binary = path.join(temporaryRoot, 'kb-devkit');
  try {
    assert.equal(prepare.steps.find((step) => step.uses?.startsWith('actions/checkout@')).with['fetch-depth'], 0);
    assert.equal(workflow.env.DEFAULT_BRANCH, '${{ github.event.repository.default_branch }}');
    assert.equal(prepare.env.VERIFICATION_PROFILE, "${{ inputs.profile || github.event.inputs.profile || 'stream' }}");
    assert.equal(prepare.env.REMOTE_BASE_REF, "${{ github.event_name == 'push' && format('origin/{0}', github.event.repository.default_branch) || '' }}");
    assert.equal(prepare.env.REMOTE_REF_NAME, '${{ github.ref_name }}');
    mkdirSync(home);
    const goPaths = execFileSync('go', ['env', 'GOPATH', 'GOMODCACHE', 'GOCACHE'], { encoding: 'utf8' }).trim().split('\n');
    const controlledGoEnv = { PATH: process.env.PATH, HOME: home, GOPATH: goPaths[0], GOMODCACHE: goPaths[1], GOCACHE: goPaths[2], GOTOOLCHAIN: 'local', GOWORK: 'off', GOFLAGS: '', GOENV: 'off' };
    execFileSync('go', ['build', '-o', binary, '.'], { cwd: path.join(root, 'tools/kb-devkit'), env: controlledGoEnv, stdio: 'pipe' });
    const affectedPath = path.join(temporaryRoot, 'affected.json');
    const selectionRun = spawnSync(process.execPath, ['scripts/ci/resolve-remote-selection.mjs', 'candidate', affectedPath, binary], {
      cwd: root, encoding: 'utf8', env: { ...controlledGoEnv, VERIFICATION_PROFILE: 'candidate', REMOTE_REF_NAME: 'master' },
    });
    assert.equal(selectionRun.status, 0, `real candidate selection failed: ${selectionRun.stderr}`);
    const affected = readFileSync(affectedPath, 'utf8');
    const selectionEvidence = JSON.parse(affected).data;
    const selection = parseAffectedSelection(affected, 'candidate');
    assert.equal(selectionEvidence.mode, 'full');
    assert.match(selectionEvidence.baseSha, /^[0-9a-f]{40}$/);
    const sharedInputPath = path.join(temporaryRoot, 'shared-inputs.json');
    writeFileSync(sharedInputPath, JSON.stringify(['core/plugin-contracts/src/color-policy.mjs']));
    const sharedSelection = spawnSync(binary, ['--config', path.join(root, 'devkit.yaml'), 'affected', '--changed-files-file', sharedInputPath, '--json'], {
      cwd: root, encoding: 'utf8', env: controlledGoEnv,
    });
    assert.equal(sharedSelection.status, 0, `real shared-input selection failed: ${sharedSelection.stderr}`);
    const sharedData = JSON.parse(sharedSelection.stdout).data;
    assert.equal(sharedData.selectionReason, 'full: configured shared input core/plugin-contracts/src/color-policy.mjs');
    assert.equal(sharedData.packages.length, selectionEvidence.packages.length);
    const planPath = path.join(temporaryRoot, 'plan.json');
    const githubOutput = path.join(temporaryRoot, 'github-output');
    const planRun = spawnSync(process.execPath, ['scripts/ci/remote-verify-plan.mjs', 'candidate', affectedPath, planPath, githubOutput], { cwd: root, encoding: 'utf8' });
    assert.equal(planRun.status, 0, `real candidate plan failed: ${planRun.stderr}`);
    const matrix = JSON.parse(readFileSync(planPath, 'utf8'));
    const outputs = readFileSync(githubOutput, 'utf8');
    assert.match(outputs, /selection_mode=full/);
    assert.match(outputs, /selection_base_sha=[0-9a-f]{40}/);
    assert.match(outputs, /selected_packages=\[/);
    const gatedPackages = matrix.dependent.include.filter(({ stage }) => stage === profile.packageTestStage).flatMap(({ packages = [] }) => packages);
    const kbRunnerModule = 'github.com/kb-labs/kb-runner';
    const serviceE2ePackage = '@kb-labs/e2e-services';
    const pluginE2ePackage = '@kb-labs/e2e-plugins';
    const webPackage = 'kb-labs-web';
    assert.ok(selection.packages.includes(serviceE2ePackage), 'candidate build selection must retain the services E2E package');
    assert.ok(!selection.unitTestPackages.includes(serviceE2ePackage), 'services E2E package has no unit-test task');
    assert.ok(!gatedPackages.includes(serviceE2ePackage), 'services E2E package must not create an empty unit-test shard');
    assert.ok(selection.packages.includes(pluginE2ePackage), 'candidate build selection must retain the plugin E2E package');
    assert.ok(!selection.unitTestPackages.includes(pluginE2ePackage), 'plugin E2E package has an e2e task, not a unit-test task');
    assert.ok(selection.packages.includes(webPackage), 'candidate build selection must retain the web package');
    assert.ok(!selection.unitTestPackages.includes(webPackage), 'web package has no unit-test task');
    assert.ok(!selection.internalToolPackages.includes(kbRunnerModule), 'frozen kb-runner tests are absent from automatic internal-tool shards');
    assert.ok(selection.skippedManualTasks.some((task) => task.package === kbRunnerModule && task.task === 'test'), 'prepare evidence reports the frozen task as manually skipped');
    assert.ok(!selection.buildPackages.includes(kbRunnerModule), 'frozen kb-runner build is absent from automatic candidate build packages');
    assert.ok(selection.skippedManualTasks.some((task) => task.package === kbRunnerModule && task.task === 'build'), 'prepare evidence reports the frozen build as manually skipped');
    assert.match(outputs, /skipped_manual_tasks=.*kb-labs\/kb-runner/);
    assert.match(outputs, /build_packages=/);
    assert.doesNotMatch(outputs.match(/build_packages=([^\n]*)/)?.[1] ?? '', /kb-labs\/kb-runner/);
    assert.ok(!gatedPackages.includes(kbRunnerModule));
    for (const name of ['@kb-labs/commit', '@kb-labs/e2e-delivery', '@kb-labs/e2e-shared', '@kb-labs/e2e-platform', '@kb-labs/e2e-llm-deterministic', '@kb-labs/core-platform']) {
      assert.ok(gatedPackages.includes(name), `candidate plan omitted ${name}`);
    }
    assert.deepEqual(gatedPackages.sort(), selection.unitTestPackages.sort());
    const kbCreatePackageShards = matrix.dependent.include.filter(({ stage, packages = [] }) =>
      stage === profile.packageTestStage && packages.includes('kb-create'));
    assert.equal(kbCreatePackageShards.length, 1, 'candidate runs the kb-create test task once as an ordinary package shard');
    assert.ok(!matrix.dependent.include.some(({ stage }) => stage === 'kb-create-go-suite'),
      'candidate must not schedule a duplicate dedicated kb-create suite');
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

test('candidate selector forces full package checks for every non-stream ref despite base_ref input', () => {
  const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), 'remote-selection-ref-policy-'));
  const selectionPath = path.join(temporaryRoot, 'selection.json');
  const fakeDevkit = path.join(temporaryRoot, 'kb-devkit');
  try {
    const home = path.join(temporaryRoot, 'home');
    mkdirSync(home);
    const goPaths = execFileSync('go', ['env', 'GOPATH', 'GOMODCACHE', 'GOCACHE'], { encoding: 'utf8' }).trim().split('\n');
    const controlledGoEnv = { PATH: process.env.PATH, HOME: home, GOPATH: goPaths[0], GOMODCACHE: goPaths[1], GOCACHE: goPaths[2], GOTOOLCHAIN: 'local', GOWORK: 'off', GOFLAGS: '', GOENV: 'off' };
    execFileSync('go', ['build', '-o', fakeDevkit, '.'], { cwd: path.join(root, 'tools/kb-devkit'), env: controlledGoEnv, stdio: 'pipe' });
    const workflow = readYaml('.github/workflows/remote-verify.yml');
    const prepareEnv = workflow.jobs.prepare.env;
    assert.equal(prepareEnv.REMOTE_REF_NAME, '${{ github.ref_name }}');
    let fullPackages;
    for (const branch of ['agent/j90-integration', 'master', 'release/1.0', 'feature/other', 'verify-candidate/release/20261118T120000Z-abc']) {
      const producer = spawnSync(process.execPath, ['scripts/ci/resolve-remote-selection.mjs', 'candidate', selectionPath, fakeDevkit], {
        cwd: root,
        encoding: 'utf8',
        env: { ...controlledGoEnv, VERIFICATION_PROFILE: 'candidate', REMOTE_REF_NAME: branch, REMOTE_BASE_REF: 'HEAD' },
      });
      assert.equal(producer.status, 0, `${branch} selector failed: ${producer.stderr}`);
      const selection = JSON.parse(readFileSync(selectionPath, 'utf8')).data;
      assert.equal(selection.mode, 'full', `${branch} must run full regardless of base_ref`);
      assert.match(selection.selectionReason, /^full:/i);
      assert.ok(selection.packages.length > 0, `${branch} must not return an empty workspace selection`);
      if (!fullPackages) fullPackages = selection.packages;
      assert.deepEqual(selection.packages, fullPackages, `${branch} must select the complete workspace package set`);
    }
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

test('verify stream detects a trusted base that resolves to HEAD and explains the full fallback', () => {
  const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), 'remote-selection-head-base-'));
  const selectionPath = path.join(temporaryRoot, 'selection.json');
  const fakeDevkit = path.join(temporaryRoot, 'kb-devkit');
  const gitShim = path.join(temporaryRoot, 'git-shim');
  try {
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    mkdirSync(gitShim);
    writeFileSync(path.join(gitShim, 'git'), `#!/bin/sh\nif [ "$1" = "show-ref" ] && [ "$4" = "refs/remotes/origin/master" ]; then exec '${realGit}' rev-parse HEAD; fi\nexec '${realGit}' "$@"\n`);
    chmodSync(path.join(gitShim, 'git'), 0o755);
    writeFileSync(fakeDevkit, '#!/bin/sh\nprintf \'%s\\n\' \'{"ok":true,"data":{"packages":["@kb-labs/core-platform"],"buildPackages":["@kb-labs/core-platform"],"testPackages":["@kb-labs/core-platform"],"internalToolPackages":[],"selectionReason":"affected"}}\'\n');
    chmodSync(fakeDevkit, 0o755);
    const producer = spawnSync(process.execPath, ['scripts/ci/resolve-remote-selection.mjs', 'stream', selectionPath, fakeDevkit], {
      cwd: root, encoding: 'utf8', env: { ...process.env, PATH: `${gitShim}:${process.env.PATH}`, VERIFICATION_PROFILE: 'stream', DEFAULT_BRANCH: 'master', REMOTE_TARGET_SHA: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(), REMOTE_REF_NAME: 'verify/stream/head-base', REMOTE_BASE_REF: 'origin/master' },
    });
    assert.equal(producer.status, 0, `HEAD-equal candidate selector failed: ${producer.stderr}`);
    const selection = JSON.parse(readFileSync(selectionPath, 'utf8')).data;
    assert.equal(selection.mode, 'full');
    assert.match(selection.selectionReason, /full: selected base resolves to HEAD/i);
    assert.deepEqual(selection.packages, ['@kb-labs/core-platform']);
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

test('verify stream selects affected packages against the pinned master SHA', () => {
  const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), 'remote-selection-eligible-stream-'));
  const selectionPath = path.join(temporaryRoot, 'selection.json');
  const fakeDevkit = path.join(temporaryRoot, 'kb-devkit');
  const gitShim = path.join(temporaryRoot, 'git-shim');
  try {
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    mkdirSync(gitShim);
    writeFileSync(path.join(gitShim, 'git'), `#!/bin/sh\nif [ "$1" = "show-ref" ] && [ "$4" = "refs/remotes/origin/master" ]; then printf '%s\\n' '${FIXTURE_BASE_SHA}'; exit 0; fi\nif [ "$1" = "cat-file" ] && [ "$2" = "-t" ]; then printf '%s\\n' 'commit'; exit 0; fi\nif [ "$1" = "merge-base" ]; then printf '%s\\n' "$2"; exit 0; fi\nif [ "$1" = "diff" ]; then printf '%s\\n' 'core/plugin-contracts/src/color-policy.mjs'; exit 0; fi\nexec '${realGit}' "$@"\n`);
    chmodSync(path.join(gitShim, 'git'), 0o755);
    writeFileSync(fakeDevkit, '#!/bin/sh\nprintf \'%s\\n\' \'{"ok":true,"data":{"packages":["@kb-labs/core-platform"],"buildPackages":["@kb-labs/core-platform"],"testPackages":["@kb-labs/core-platform"],"internalToolPackages":[],"selectionReason":"affected"}}\'\n');
    chmodSync(fakeDevkit, 0o755);
    const producer = spawnSync(process.execPath, ['scripts/ci/resolve-remote-selection.mjs', 'stream', selectionPath, fakeDevkit], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${gitShim}:${process.env.PATH}`, VERIFICATION_PROFILE: 'stream', DEFAULT_BRANCH: 'master', REMOTE_TARGET_SHA: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(), REMOTE_REF_NAME: 'verify/stream/affected', REMOTE_BASE_REF: 'origin/master' },
    });
    assert.equal(producer.status, 0, `eligible agent selection failed: ${producer.stderr}`);
    const selection = JSON.parse(readFileSync(selectionPath, 'utf8')).data;
    assert.equal(selection.mode, 'affected');
    assert.equal(selection.selectionReason, 'affected');
    assert.match(selection.baseSha, /^[0-9a-f]{40}$/);
      assert.equal(selection.changedPathCount, 1);
    assert.deepEqual(selection.packages, ['@kb-labs/core-platform']);
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

test('verify stream pins the trusted remote ref once and runs real Git plus DevKit selection', () => {
  const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), 'remote-selection-real-git-'));
  const fixture = path.join(temporaryRoot, 'checkout');
  const binary = path.join(temporaryRoot, 'kb-devkit');
  const gitShim = path.join(temporaryRoot, 'git-shim');
  const gitLog = path.join(temporaryRoot, 'git-commands.log');
  const selectionPath = path.join(temporaryRoot, 'selection.json');
  try {
    const goPaths = execFileSync('go', ['env', 'GOPATH', 'GOMODCACHE', 'GOCACHE'], { encoding: 'utf8' }).trim().split('\n');
    const home = path.join(temporaryRoot, 'home');
    mkdirSync(home);
    const goEnv = { PATH: process.env.PATH, HOME: home, GOPATH: goPaths[0], GOMODCACHE: goPaths[1], GOCACHE: goPaths[2], GOTOOLCHAIN: 'local', GOWORK: 'off', GOFLAGS: '', GOENV: 'off' };
    execFileSync('go', ['build', '-o', binary, '.'], { cwd: path.join(root, 'tools/kb-devkit'), env: goEnv, stdio: 'pipe' });
    execFileSync('git', ['clone', '--shared', '--no-checkout', root, fixture], { stdio: 'pipe' });
    execFileSync('git', ['checkout', '--detach', 'HEAD'], { cwd: fixture, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Remote selection test'], { cwd: fixture });
    execFileSync('git', ['config', 'user.email', 'remote-selection@example.invalid'], { cwd: fixture });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fixture, encoding: 'utf8' }).trim();
    execFileSync('git', ['update-ref', 'refs/remotes/origin/master', baseSha], { cwd: fixture });
    for (const file of ['resolve-remote-selection.mjs', 'remote-selection-base.mjs', 'remote-changed-files.mjs']) {
      copyFileSync(path.join(root, 'scripts/ci', file), path.join(fixture, 'scripts/ci', file));
    }
    const changedFile = path.join(fixture, 'core/platform/src/index.ts');
    writeFileSync(changedFile, `${readFileSync(changedFile, 'utf8')}\n// remote selection fixture\n`);
    execFileSync('git', ['add', 'core/platform/src/index.ts'], { cwd: fixture });
    execFileSync('git', ['commit', '-m', 'test: change one package for remote selection'], { cwd: fixture, stdio: 'pipe' });
    const targetSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fixture, encoding: 'utf8' }).trim();
    mkdirSync(gitShim);
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    writeFileSync(path.join(gitShim, 'git'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${gitLog}'\nif [ "$1" = "merge-base" ]; then '${realGit}' update-ref refs/remotes/origin/master '${targetSha}'; fi\nexec '${realGit}' "$@"\n`);
    chmodSync(path.join(gitShim, 'git'), 0o755);
    const result = spawnSync(process.execPath, ['scripts/ci/resolve-remote-selection.mjs', 'stream', selectionPath, binary], {
      cwd: fixture,
      encoding: 'utf8',
      env: { ...goEnv, PATH: `${gitShim}:${process.env.PATH}`, DEFAULT_BRANCH: 'master', REMOTE_TARGET_SHA: targetSha, REMOTE_REF_NAME: 'verify/integration-fixture', REMOTE_BASE_REF: 'origin/master' },
    });
    assert.equal(result.status, 0, `real Git/DevKit resolver failed: ${result.stderr}`);
    const selected = JSON.parse(readFileSync(selectionPath, 'utf8')).data;
    const fullPath = path.join(temporaryRoot, 'full.json');
    const fullResult = spawnSync(process.execPath, ['scripts/ci/resolve-remote-selection.mjs', 'stream', fullPath, binary], {
      cwd: fixture,
      encoding: 'utf8',
      env: { ...goEnv, PATH: `${gitShim}:${process.env.PATH}`, DEFAULT_BRANCH: 'master', REMOTE_TARGET_SHA: targetSha, REMOTE_REF_NAME: 'master', REMOTE_BASE_REF: '' },
    });
    assert.equal(fullResult.status, 0, `real full-selection resolver failed: ${fullResult.stderr}`);
    const full = JSON.parse(readFileSync(fullPath, 'utf8')).data;
    assert.equal(selected.mode, 'affected');
    assert.equal(selected.baseSha, baseSha);
    assert.equal(selected.changedPathCount, 1);
    assert.ok(selected.packages.includes('@kb-labs/core-platform'));
    assert.ok(selected.packages.length < full.packages.length);
    const commands = readFileSync(gitLog, 'utf8').trim().split('\n');
    const resolveCommands = commands.filter((command) => command === `show-ref --verify --hash refs/remotes/origin/master`);
    assert.equal(resolveCommands.length, 1, 'the canonical remote base must be resolved exactly once');
    assert.ok(commands.includes(`merge-base ${baseSha} ${targetSha}`));
    assert.ok(commands.some((command) => command.includes(`${baseSha} ${targetSha}`)));
    assert.equal(execFileSync('git', ['show-ref', '--verify', '--hash', 'refs/remotes/origin/master'], { cwd: fixture, encoding: 'utf8' }).trim(), targetSha);

    const mismatch = spawnSync(process.execPath, ['scripts/ci/resolve-remote-selection.mjs', 'stream', selectionPath, binary], {
      cwd: fixture, encoding: 'utf8', env: { ...goEnv, PATH: `${gitShim}:${process.env.PATH}`, DEFAULT_BRANCH: 'master', REMOTE_TARGET_SHA: '0'.repeat(40), REMOTE_REF_NAME: 'verify/target-mismatch', REMOTE_BASE_REF: 'origin/master' },
    });
    assert.notEqual(mismatch.status, 0);
    assert.match(mismatch.stderr, /does not match requested target/);

    execFileSync('git', ['checkout', '--detach', baseSha], { cwd: fixture, stdio: 'pipe' });
    writeFileSync(path.join(fixture, 'core/platform/src/divergent-fixture.ts'), 'export const divergent = true;\n');
    execFileSync('git', ['add', 'core/platform/src/divergent-fixture.ts'], { cwd: fixture });
    execFileSync('git', ['commit', '-m', 'test: divergent baseline'], { cwd: fixture, stdio: 'pipe' });
    const divergedSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fixture, encoding: 'utf8' }).trim();
    execFileSync('git', ['update-ref', 'refs/remotes/origin/master', divergedSha], { cwd: fixture });
    execFileSync('git', ['checkout', '--detach', targetSha], { cwd: fixture, stdio: 'pipe' });
    const divergentPath = path.join(temporaryRoot, 'divergent.json');
    const divergent = spawnSync(process.execPath, ['scripts/ci/resolve-remote-selection.mjs', 'stream', divergentPath, binary], {
      cwd: fixture, encoding: 'utf8', env: { ...goEnv, PATH: `${gitShim}:${process.env.PATH}`, DEFAULT_BRANCH: 'master', REMOTE_TARGET_SHA: targetSha, REMOTE_REF_NAME: 'verify/divergent-base', REMOTE_BASE_REF: 'origin/master' },
    });
    assert.equal(divergent.status, 0, `divergent base did not use full fallback: ${divergent.stderr}`);
    const divergentSelection = JSON.parse(readFileSync(divergentPath, 'utf8')).data;
    assert.equal(divergentSelection.mode, 'full');
    assert.match(divergentSelection.selectionReason, /not an ancestor/);

    execFileSync('git', ['update-ref', '-d', 'refs/remotes/origin/master'], { cwd: fixture });
    execFileSync('git', ['tag', 'master', baseSha], { cwd: fixture });
    const missingBasePath = path.join(temporaryRoot, 'missing-base.json');
    const missingBase = spawnSync(process.execPath, ['scripts/ci/resolve-remote-selection.mjs', 'stream', missingBasePath, binary], {
      cwd: fixture, encoding: 'utf8', env: { ...goEnv, PATH: `${gitShim}:${process.env.PATH}`, DEFAULT_BRANCH: 'master', REMOTE_TARGET_SHA: targetSha, REMOTE_REF_NAME: 'verify/missing-exact-ref', REMOTE_BASE_REF: 'origin/master' },
    });
    assert.equal(missingBase.status, 0, `missing exact ref did not use full fallback: ${missingBase.stderr}`);
    const missingSelection = JSON.parse(readFileSync(missingBasePath, 'utf8')).data;
    assert.equal(missingSelection.mode, 'full');
    assert.match(missingSelection.selectionReason, /base could not be resolved/);
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

test('candidate remains full and verify stream uses the pinned master commit', () => {
  const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), 'remote-selection-trunk-stream-'));
  const selectionPath = path.join(temporaryRoot, 'selection.json');
  const fakeDevkit = path.join(temporaryRoot, 'kb-devkit');
  const gitShim = path.join(temporaryRoot, 'git-shim');
  try {
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    mkdirSync(gitShim);
    writeFileSync(path.join(gitShim, 'git'), `#!/bin/sh\nif [ "$1" = "show-ref" ] && [ "$4" = "refs/remotes/origin/master" ]; then printf '%s\\n' '${FIXTURE_BASE_SHA}'; exit 0; fi\nif [ "$1" = "cat-file" ] && [ "$2" = "-t" ]; then printf '%s\\n' 'commit'; exit 0; fi\nif [ "$1" = "merge-base" ]; then printf '%s\\n' "$2"; exit 0; fi\nif [ "$1" = "diff" ]; then printf '%s\\n' 'core/platform/src/index.ts'; exit 0; fi\nexec '${realGit}' "$@"\n`);
    chmodSync(path.join(gitShim, 'git'), 0o755);
    writeFileSync(fakeDevkit, '#!/bin/sh\nprintf \'%s\\n\' \'{"ok":true,"data":{"packages":["@kb-labs/core-platform"],"buildPackages":["@kb-labs/core-platform"],"testPackages":["@kb-labs/core-platform"],"internalToolPackages":[],"selectionReason":"affected"}}\'\n');
    chmodSync(fakeDevkit, 0o755);
    for (const branch of ['batch/cases/S-010.1', 'verify/short-lived-fix', 'verify-candidate/release/sha']) {
      const producer = spawnSync(process.execPath, ['scripts/ci/resolve-remote-selection.mjs', 'candidate', selectionPath, fakeDevkit], {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, PATH: `${gitShim}:${process.env.PATH}`, VERIFICATION_PROFILE: 'candidate', REMOTE_REF_NAME: branch, REMOTE_BASE_REF: 'origin/master' },
      });
      assert.equal(producer.status, 0, `${branch} selection failed: ${producer.stderr}`);
      const selection = JSON.parse(readFileSync(selectionPath, 'utf8')).data;
      assert.equal(selection.mode, 'full', branch);
      assert.match(selection.selectionReason, /candidate verification selects the complete workspace/);
    }
    const producer = spawnSync(process.execPath, ['scripts/ci/resolve-remote-selection.mjs', 'stream', selectionPath, fakeDevkit], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${gitShim}:${process.env.PATH}`, VERIFICATION_PROFILE: 'stream', DEFAULT_BRANCH: 'master', REMOTE_TARGET_SHA: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(), REMOTE_REF_NAME: 'verify/stream/sha', REMOTE_BASE_REF: 'origin/master' },
    });
    assert.equal(producer.status, 0, `verify stream selection failed: ${producer.stderr}`);
    const streamSelection = JSON.parse(readFileSync(selectionPath, 'utf8')).data;
    assert.equal(streamSelection.mode, 'affected');
    assert.equal(streamSelection.changedPathCount, 1);
    assert.deepEqual(streamSelection.packages, ['@kb-labs/core-platform']);
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

test('verify stream converts an empty diff to a full selection with a reason', () => {
  const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), 'remote-selection-empty-diff-'));
  const selectionPath = path.join(temporaryRoot, 'selection.json');
  const fakeDevkit = path.join(temporaryRoot, 'kb-devkit');
  const gitShim = path.join(temporaryRoot, 'git-shim');
  try {
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    mkdirSync(gitShim);
    writeFileSync(path.join(gitShim, 'git'), `#!/bin/sh\nif [ "$1" = "show-ref" ] && [ "$4" = "refs/remotes/origin/master" ]; then printf '%s\\n' '${FIXTURE_BASE_SHA}'; exit 0; fi\nif [ "$1" = "cat-file" ] && [ "$2" = "-t" ]; then printf '%s\\n' 'commit'; exit 0; fi\nif [ "$1" = "merge-base" ]; then printf '%s\\n' "$2"; exit 0; fi\nif [ "$1" = "diff" ]; then exit 0; fi\nexec '${realGit}' "$@"\n`);
    chmodSync(path.join(gitShim, 'git'), 0o755);
    writeFileSync(fakeDevkit, '#!/bin/sh\nprintf \'%s\\n\' \'{"ok":true,"data":{"packages":["@kb-labs/core-platform"],"buildPackages":["@kb-labs/core-platform"],"testPackages":["@kb-labs/core-platform"],"internalToolPackages":[],"selectionReason":"affected"}}\'\n');
    chmodSync(fakeDevkit, 0o755);
    const producer = spawnSync(process.execPath, ['scripts/ci/resolve-remote-selection.mjs', 'stream', selectionPath, fakeDevkit], {
      cwd: root, encoding: 'utf8', env: { ...process.env, PATH: `${gitShim}:${process.env.PATH}`, VERIFICATION_PROFILE: 'stream', DEFAULT_BRANCH: 'master', REMOTE_TARGET_SHA: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(), REMOTE_REF_NAME: 'verify/stream/empty', REMOTE_BASE_REF: 'origin/master' },
    });
    assert.equal(producer.status, 0, `empty-diff selector failed: ${producer.stderr}`);
    const selection = JSON.parse(readFileSync(selectionPath, 'utf8')).data;
    assert.equal(selection.mode, 'full');
    assert.equal(selection.changedPathCount, 0);
    assert.match(selection.selectionReason, /full: candidate diff is empty/);
    assert.deepEqual(selection.packages, ['@kb-labs/core-platform']);
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

test('verify stream retries an empty result for a non-empty diff using the complete selection', () => {
  const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), 'remote-selection-empty-result-'));
  const selectionPath = path.join(temporaryRoot, 'selection.json');
  const callsPath = path.join(temporaryRoot, 'calls');
  const fakeDevkit = path.join(temporaryRoot, 'kb-devkit');
  const gitShim = path.join(temporaryRoot, 'git-shim');
  try {
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    mkdirSync(gitShim);
    writeFileSync(path.join(gitShim, 'git'), `#!/bin/sh\nif [ "$1" = "show-ref" ] && [ "$4" = "refs/remotes/origin/master" ]; then printf '%s\\n' '${FIXTURE_BASE_SHA}'; exit 0; fi\nif [ "$1" = "cat-file" ] && [ "$2" = "-t" ]; then printf '%s\\n' 'commit'; exit 0; fi\nif [ "$1" = "merge-base" ]; then printf '%s\\n' "$2"; exit 0; fi\nif [ "$1" = "diff" ]; then printf '%s\\n' 'core/platform/src/index.ts'; exit 0; fi\nexec '${realGit}' "$@"\n`);
    chmodSync(path.join(gitShim, 'git'), 0o755);
    writeFileSync(fakeDevkit, `#!/bin/sh\ncalls=0\n[ ! -f "$REMOTE_SELECTION_CALLS" ] || calls=$(cat "$REMOTE_SELECTION_CALLS")\ncalls=$((calls + 1))\nprintf '%s' "$calls" > "$REMOTE_SELECTION_CALLS"\nif [ "$calls" -eq 1 ]; then printf '%s\\n' '{"ok":true,"data":{"packages":[],"buildPackages":[],"testPackages":[],"internalToolPackages":[],"selectionReason":"affected"}}'; else printf '%s\\n' '{"ok":true,"data":{"packages":["@kb-labs/core-platform"],"buildPackages":["@kb-labs/core-platform"],"testPackages":["@kb-labs/core-platform"],"internalToolPackages":[],"selectionReason":"full: complete workspace"}}'; fi\n`);
    chmodSync(fakeDevkit, 0o755);
    const producer = spawnSync(process.execPath, ['scripts/ci/resolve-remote-selection.mjs', 'stream', selectionPath, fakeDevkit], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${gitShim}:${process.env.PATH}`, VERIFICATION_PROFILE: 'stream', DEFAULT_BRANCH: 'master', REMOTE_TARGET_SHA: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(), REMOTE_REF_NAME: 'verify/stream/empty-affected', REMOTE_BASE_REF: 'origin/master', REMOTE_SELECTION_CALLS: callsPath },
    });
    assert.equal(producer.status, 0, `empty affected selection did not fall back: ${producer.stderr}`);
    const selection = JSON.parse(readFileSync(selectionPath, 'utf8')).data;
    assert.equal(readFileSync(callsPath, 'utf8'), '2');
    assert.equal(selection.mode, 'full');
    assert.match(selection.selectionReason, /full: empty affected selection for a non-empty diff/);
    assert.deepEqual(selection.packages, ['@kb-labs/core-platform']);
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

test('candidate workflow dispatch has no affected-base input and always selects full', () => {
  const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), 'remote-selection-forged-dispatch-'));
  const selectionPath = path.join(temporaryRoot, 'selection.json');
  const fakeDevkit = path.join(temporaryRoot, 'kb-devkit');
  try {
    const workflow = readYaml('.github/workflows/remote-verify.yml');
    const prepareEnv = workflow.jobs.prepare.env;
    assert.equal(prepareEnv.REMOTE_REF_NAME, '${{ github.ref_name }}');
    assert.equal(prepareEnv.REMOTE_BASE_REF, "${{ github.event_name == 'push' && format('origin/{0}', github.event.repository.default_branch) || '' }}");
    assert.equal(workflow.on.workflow_dispatch.inputs.base_ref, undefined);
    assert.equal(workflow.on.workflow_call.inputs.base_ref, undefined);
    writeFileSync(fakeDevkit, '#!/bin/sh\nprintf \'%s\\n\' \'{"ok":true,"data":{"packages":["@kb-labs/core-platform"],"buildPackages":["@kb-labs/core-platform"],"testPackages":["@kb-labs/core-platform"],"internalToolPackages":[],"selectionReason":"affected"}}\'\n');
    chmodSync(fakeDevkit, 0o755);
    const producer = spawnSync(process.execPath, ['scripts/ci/resolve-remote-selection.mjs', 'candidate', selectionPath, fakeDevkit], {
      cwd: root, encoding: 'utf8', env: { ...process.env, VERIFICATION_PROFILE: 'candidate', REMOTE_REF_NAME: 'verify-candidate/release/sha', REMOTE_BASE_REF: 'origin/master' },
    });
    assert.equal(producer.status, 0, `forged dispatch selector failed: ${producer.stderr}`);
    const selection = JSON.parse(readFileSync(selectionPath, 'utf8')).data;
    assert.equal(selection.mode, 'full');
    assert.match(selection.selectionReason, /candidate verification selects the complete workspace/);
    assert.deepEqual(selection.packages, ['@kb-labs/core-platform']);
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

test('stream profile cannot run affected checks on a protected ref with supplied master base', () => {
  const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), 'remote-selection-protected-stream-'));
  const selectionPath = path.join(temporaryRoot, 'selection.json');
  const fakeDevkit = path.join(temporaryRoot, 'kb-devkit');
  try {
    writeFileSync(fakeDevkit, '#!/bin/sh\nprintf \'%s\\n\' \'{"ok":true,"data":{"packages":["@kb-labs/core-platform"],"buildPackages":["@kb-labs/core-platform"],"testPackages":["@kb-labs/core-platform"],"internalToolPackages":[],"selectionReason":"affected"}}\'\n');
    chmodSync(fakeDevkit, 0o755);
    const producer = spawnSync(process.execPath, ['scripts/ci/resolve-remote-selection.mjs', 'stream', selectionPath, fakeDevkit], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, VERIFICATION_PROFILE: 'stream', DEFAULT_BRANCH: 'master', REMOTE_TARGET_SHA: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(), REMOTE_REF_NAME: 'master', REMOTE_BASE_REF: 'origin/master' },
    });
    assert.equal(producer.status, 0, `protected stream selection failed: ${producer.stderr}`);
    const selection = JSON.parse(readFileSync(selectionPath, 'utf8')).data;
    assert.equal(selection.mode, 'full');
    assert.match(selection.selectionReason, /full: ref master is not eligible for affected selection/);
    assert.deepEqual(selection.packages, ['@kb-labs/core-platform']);
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

test('verify stream retries a malformed affected selection against the full workspace', () => {
  const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), 'remote-selection-fallback-'));
  const selectionPath = path.join(temporaryRoot, 'selection.json');
  const callsPath = path.join(temporaryRoot, 'calls');
  const fakeDevkit = path.join(temporaryRoot, 'kb-devkit');
  const gitShim = path.join(temporaryRoot, 'git-shim');
  try {
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    mkdirSync(gitShim);
    writeFileSync(path.join(gitShim, 'git'), `#!/bin/sh\nif [ "$1" = "show-ref" ] && [ "$4" = "refs/remotes/origin/master" ]; then printf '%s\\n' '${FIXTURE_BASE_SHA}'; exit 0; fi\nif [ "$1" = "cat-file" ] && [ "$2" = "-t" ]; then printf '%s\\n' 'commit'; exit 0; fi\nif [ "$1" = "merge-base" ]; then printf '%s\\n' "$2"; exit 0; fi\nif [ "$1" = "diff" ]; then printf '%s\\n' 'core/platform/src/index.ts'; exit 0; fi\nexec '${realGit}' "$@"\n`);
    chmodSync(path.join(gitShim, 'git'), 0o755);
    writeFileSync(fakeDevkit, `#!/bin/sh\ncalls=0\n[ ! -f "$REMOTE_SELECTION_CALLS" ] || calls=$(cat "$REMOTE_SELECTION_CALLS")\ncalls=$((calls + 1))\nprintf '%s' "$calls" > "$REMOTE_SELECTION_CALLS"\nif [ "$calls" -eq 1 ]; then printf 'not-json\n'; else printf '%s\n' '{"ok":true,"data":{"packages":["@kb-labs/core-platform"],"buildPackages":["@kb-labs/core-platform"],"testPackages":["@kb-labs/core-platform"],"internalToolPackages":[],"selectionReason":"affected"}}'; fi\n`);
    chmodSync(fakeDevkit, 0o755);
    const producer = spawnSync(process.execPath, ['scripts/ci/resolve-remote-selection.mjs', 'stream', selectionPath, fakeDevkit], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${gitShim}:${process.env.PATH}`, VERIFICATION_PROFILE: 'stream', DEFAULT_BRANCH: 'master', REMOTE_TARGET_SHA: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(), REMOTE_REF_NAME: 'verify/x231-test-strategy', REMOTE_BASE_REF: 'origin/master', REMOTE_SELECTION_CALLS: callsPath },
    });
    assert.equal(producer.status, 0, `candidate selection did not fall back to full: ${producer.stderr}`);
    const selection = JSON.parse(readFileSync(selectionPath, 'utf8')).data;
    assert.equal(readFileSync(callsPath, 'utf8'), '2');
    assert.equal(selection.mode, 'full');
    assert.equal(selection.selectionReason, 'full: affected computation failed; selected the complete workspace');
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
});
