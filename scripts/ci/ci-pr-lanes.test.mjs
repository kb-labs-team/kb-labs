import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { test } from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const workflow = (file) => load(readFileSync(join(root, '.github/workflows', file), 'utf8'));
const ciPr = workflow('ci-pr.yml');
const devkit = load(readFileSync(join(root, 'devkit.yaml'), 'utf8'));
const installerJourney = load(readFileSync(join(root, '.github/workflows/reusable-installer-journey.yml'), 'utf8'));

const jobs = Object.entries(ciPr.jobs);
const runs = (job) => (job.steps ?? []).filter((step) => typeof step.run === 'string');
const devkitTestRuns = (job) => runs(job).filter((step) => /kb-devkit run test(:cli)?\b/.test(step.run));

// The non-shipped set is the devkit.yaml categories that declare the lane; the
// workflow only names the lane, never a package.
const internalLane = [...new Set(Object.values(devkit.workspace.categories).map((c) => c.releaseLane).filter(Boolean))];

test('devkit.yaml declares exactly one non-shipped lane for the CI split to name', () => {
  assert.deepEqual(internalLane, ['internal-tool']);
});

// case: S-262.7
test('workspace package tests run the declared test script for plugin-entry packages', () => {
  const pluginTest = devkit.tasks.test.find((task) => task.categories?.includes('plugin-entry'));

  assert.ok(pluginTest, 'plugin-entry packages must have a workspace test task');
  assert.equal(pluginTest.command, 'pnpm run test');
  assert.deepEqual(pluginTest.deps, ['build']);

  const registryPackage = JSON.parse(readFileSync(join(root, 'plugins/marketplace-registry/package.json'), 'utf8'));
  assert.match(registryPackage.scripts.test, /vitest run/);
  assert.match(registryPackage.scripts['test:cli'], /vitest run --config vitest\.cli\.config\.ts/);
  assert.notEqual(pluginTest.command, 'pnpm run test:cli');
});

// case: S-262.7
test('master unit tests use the shipped lane while lint and type-check stay workspace-wide', () => {
  const ci = load(readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8'));
  const steps = ci.jobs.checks.steps;
  const shipped = steps.find((step) => step.name === 'Run ${{ matrix.task }} (shipped lane)');
  const broad = steps.find((step) => step.name === 'Run ${{ matrix.task }} (lint / type-check)');
  const corepack = steps.find((step) => step.name === 'Prepare pinned Corepack pnpm cache');

  assert.equal(corepack.if, "matrix.task == 'test' || matrix.task == 'test:cli'");
  assert.equal(corepack.run, 'corepack pnpm --version');
  assert.ok(steps.indexOf(corepack) < steps.indexOf(shipped));
  assert.equal(shipped.if, "github.event_name == 'workflow_dispatch' && inputs.run-full != true && (matrix.task == 'test' || matrix.task == 'test:cli')");
  assert.match(shipped.run, /kb-devkit run \$\{\{ matrix\.task \}\} --lane shipped --no-cache/);
  assert.equal(broad.if, "matrix.task == 'lint' || matrix.task == 'type-check'");
  assert.match(broad.run, /kb-devkit run \$\{\{ matrix\.task \}\} --no-cache/);
  assert.doesNotMatch(broad.run, /--lane/);
});

// case: S-262.7
test('bootstrap reuses reproducible kb-devkit by source and ABI, with a safe build fallback', () => {
  const steps = workflow('build-go-tools.yml').jobs.build.steps;
  const cache = steps.find((step) => step.id === 'kb-devkit-cache');
  const collect = steps.find((step) => step.name === 'Build and collect the host Go tools');
  const buildScript = readFileSync(join(root, 'scripts/ci/build-kb-devkit-bootstrap.sh'), 'utf8');

  assert.equal(cache.uses, 'actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9');
  assert.equal(cache.with.path, 'go-tools-cache/kb-devkit');
  assert.match(cache.with.key, /runner\.os.*runner\.arch.*go1\.26\.12.*hashFiles/);
  assert.doesNotMatch(cache.with.key, /github\.sha/);
  for (const source of ['tools/kb-devkit/**/*', 'tools/clikit/**/*', 'scripts/ci/build-kb-devkit-bootstrap.sh', 'go.work', 'go.work.sum']) {
    assert.ok(cache.with.key.includes(source), `cache key must include ${source}`);
  }
  assert.match(collect.run, /if \[ -x go-tools-cache\/kb-devkit \]/);
  assert.match(collect.run, /cached_version.*!=.*expected_version/);
  assert.match(collect.run, /kb-devkit ci-bootstrap \(commit none, built unknown\)/);
  assert.match(collect.run, /bash scripts\/ci\/build-kb-devkit-bootstrap\.sh/);
  assert.match(collect.run, /cp go-tools-cache\/kb-devkit tools\/kb-devkit\/kb-devkit/);
  assert.match(collect.run, /cp go-tools-cache\/kb-devkit go-tools\/kb-devkit/);
  assert.match(collect.run, /for tool in kb-dev kb-create kb-deploy kb-monitor/);
  assert.match(buildScript, /go build -trimpath -buildvcs=false/);
  assert.match(buildScript, /main\.version=ci-bootstrap -X main\.commit=none -X main\.date=unknown/);
});

test('PR CI omits broad shadow jobs while preserving base, affected, and evidence checks', () => {
  for (const removed of ['release-build-preflight', 'full-dist-for-devkit-build', 'full-unit-tests', 'devkit-checks']) {
    assert.equal(ciPr.jobs[removed], undefined, `${removed} must not run in PR CI`);
  }

  for (const retained of ['pr-structure', 'preflight', 'build-tools', 'workspace-standards', 'build', 'warm-build', 'checks', 'affected-tests', 'affected-cli-qa', 'qa-case-validation', 'internal-tool-tests',
    'affected-lint', 'e2e-test-plan', 'affected-test-plan', 'affected-check-zone-plan', 'launcher-v2-contracts', 'launcher-e2e', 'affected-release-preflight', 'affected-gate', 'ci-evidence']) {
    assert.ok(ciPr.jobs[retained], `${retained} remains part of PR CI`);
  }
  const warm = ciPr.jobs['warm-build'];
  assert.match(warm.if, /github.event_name == 'pull_request'/);
  assert.match(warm.if, /head.repo.full_name == github.repository/);
  assert.ok(!warm.needs || ![].concat(warm.needs).includes('affected-gate'));
  assert.ok(!ciPr.jobs['affected-gate'].needs.includes('warm-build'), 'the optional producer must not delay the PR gate');
  assert.ok(!ciPr.jobs['ci-evidence'].needs.includes('warm-build'), 'the optional producer must not become required evidence');
  const warmUpload = warm.steps.find(step => step.uses?.startsWith('actions/upload-artifact@'));
  assert.equal(warmUpload.with['include-hidden-files'], true);
  assert.equal(warmUpload.with.name, '${{ steps.identity.outputs.key }}');
  assert.equal(warmUpload.with['retention-days'], 2);
  assert.ok(warm.steps.some(step => step.name === 'Integration test affected JSON selection with kb-devkit'
    && step.run.includes('affected-selection-cli.integration.test.mjs')));
  const warmCas = warm.steps.find(step => step.uses === './.github/actions/devkit-cas');
  assert.equal(warmCas.with.mode, 'read-only');
  assert.equal(warmCas.with['restore-trusted-master'], 'true');
  assert.doesNotMatch(JSON.stringify(warm), /KB_DEVKIT_REMOTE_CACHE_/);
  assert.ok(ciPr.on.pull_request.types.includes('ready_for_review'), 'ready_for_review re-runs warm and advisory checks after draft exits');
  for (const jobId of ['warm-build', 'advisory-test-plan', 'advisory-checks', 'advisory-feedback']) {
    assert.match(ciPr.jobs[jobId].if, /!github\.event\.pull_request\.draft/, `${jobId} must skip on draft PRs`);
  }
  for (const step of [...warm.steps, ...ciPr.jobs.build.steps].filter(step => typeof step.run === 'string'
    && step.run.includes('affected --changed-files-file'))) {
    assert.match(step.run, /changed-paths\.json/);
    assert.doesNotMatch(step.run, /changed-paths\.txt/);
  }
  const warmLookup = ciPr.jobs.build.steps.find(step => step.name === 'Find a completed same-repository PR build artifact');
  assert.match(warmLookup.if, /merge_group/);
  assert.equal(warmLookup['timeout-minutes'], 6);
  assert.equal(warmLookup['continue-on-error'], true, 'lookup timeout must continue to the required cold build');
  assert.match(warmLookup.with.script, /findWarmBuildCandidate/);
  assert.match(warmLookup.with.script, /github\.rest\.actions\.listArtifactsForRepo/);
  const warmLookupModule = readFileSync(join(root, 'scripts/ci/warm-build-lookup.cjs'), 'utf8');
  assert.match(warmLookupModule, /source\?\.repository_id !== repoId/);
  assert.match(warmLookupModule, /source\?\.head_repository_id !== repoId/);
  assert.match(warmLookupModule, /run\.event !== 'pull_request'/);
  assert.match(warmLookupModule, /run\.head_repository\?\.full_name/);
  assert.match(warmLookupModule, /commit\?\.tree\?\.sha === expected\.tree/);
  assert.match(warmLookupModule, /commit\?\.parents\?\.\[0\]\?\.sha === expected\.base/);
  assert.match(warmLookupModule, /commit\?\.parents\?\.\[1\]\?\.sha === run\.head_sha/);
  assert.match(warmLookupModule, /if \(compatibleRunIds\.size === 0 && artifactPendingUntil\.size === 0\) return null/);
  assert.match(warmLookupModule, /DEFAULT_WAIT_MS = 240_000/);
  assert.match(warmLookupModule, /ARTIFACT_INDEX_GRACE_MS = 20_000/);
  assert.match(warmLookupModule, /Build \/ Warm TypeScript/);
  const sourceProof = ciPr.jobs.build.steps.find(step => step.name === 'Verify warm artifact producer commit');
  assert.match(sourceProof.if, /warm-lookup.outputs.found == 'true'/);
  assert.match(sourceProof.with.script, /manifest\.producerSha/);
  assert.match(sourceProof.with.script, /commit\.parents\?\.\[1\]\?\.sha === process\.env\.EXPECTED_HEAD/);
  const importWarm = ciPr.jobs.build.steps.find(step => step.name === 'Validate and import warm build artifacts');
  assert.equal(importWarm.if, "steps.warm-proof.outputs.trusted == 'true'");
  assert.equal(importWarm['continue-on-error'], true, 'bad artifacts must fall back to a cold build');
  assert.match(importWarm.run, /warm-build-artifact\.mjs verify/);
  assert.match(importWarm.run, /tarfile\.open/);
  assert.match(importWarm.run, /member\.isfile\(\)/);
  assert.equal(ciPr.jobs.build.steps.find(step => step.name === 'Build (affected dependency closure)').if,
    "steps.warm-validate.outputs.valid != 'true'");
  assert.deepEqual(ciPr.jobs.build.permissions, { contents: 'read', actions: 'read', 'pull-requests': 'read' });

  const evidenceNeeds = ciPr.jobs['ci-evidence'].needs;
  for (const id of ['preflight', 'workspace-standards', 'build', 'checks', 'affected-tests', 'affected-cli-qa', 'affected-test-plan', 'affected-check-zone-plan', 'internal-tool-tests', 'affected-lint', 'affected-release-preflight', 'affected-gate']) {
    assert.ok(evidenceNeeds.includes(id), `${id} must be represented in CI evidence`);
  }
  for (const removed of ['release-build-preflight', 'full-dist-for-devkit-build', 'full-unit-tests', 'devkit-checks']) {
    assert.ok(!evidenceNeeds.includes(removed), `${removed} must not remain a CI evidence dependency`);
  }
});

test('warm lookup errors and timeouts cannot skip the authoritative cold build', () => {
  const steps = ciPr.jobs.build.steps;
  const lookup = steps.find(step => step.name === 'Find a completed same-repository PR build artifact');
  const download = steps.find(step => step.uses?.startsWith('actions/download-artifact@') && step.if?.includes('warm-lookup.outputs.found'));
  const validate = steps.find(step => step.name === 'Validate and import warm build artifacts');
  const coldBuild = steps.find(step => step.name === 'Build (affected dependency closure)');

  assert.equal(lookup['continue-on-error'], true, 'a lookup timeout must not make the required build job stop');
  assert.match(lookup.with.script, /write\('found', 'false'\)/, 'missing output remains a cold-build fallback');
  assert.equal(download['continue-on-error'], true, 'a partial or unavailable artifact download must reach validation fallback');
  assert.equal(validate['continue-on-error'], true, 'an invalid or incomplete artifact must reach the cold build');
  assert.equal(coldBuild.if, "steps.warm-validate.outputs.valid != 'true'");
  assert.doesNotMatch(coldBuild.if, /warm-lookup/, 'cold-build scheduling depends only on validated import success');
});

test('PR preflight runs the targeted CI workflow regression suite', () => {
  const preflight = ciPr.jobs.preflight;
  const regression = preflight.steps.find((step) => step.name === 'Run CI workflow and affected-selection regression tests');
  assert.equal(regression.run,
    'node --test scripts/ci/filter-ci-only-affected-paths.test.mjs scripts/ci/ci-pr-lanes.test.mjs scripts/ci/master-smoke-workflow.test.mjs scripts/ci/platform-e2e-workflow.test.mjs scripts/ci/nightly-full-workspace.test.mjs scripts/ci/nightly-schedule-gate.test.mjs scripts/ci/affected-pr-gate.test.mjs scripts/ci/launcher-contract-selector.test.mjs scripts/ci/affected-test-shards.test.mjs scripts/ci/affected-check-zones.test.mjs scripts/ci/warm-build-artifact.test.mjs scripts/ci/warm-build-lookup.test.cjs scripts/ci/devkit-cas-build-only.test.mjs scripts/ci/affected-selection-cli.integration.test.mjs scripts/ci/import-warm-build.test.mjs scripts/ci/run-affected-advisory.test.mjs scripts/ci/remote-verify-workflow.test.mjs');
  assert.ok(ciPr.jobs['affected-gate'].needs.includes('preflight'), 'the independent gate must require workflow validation');
});

// case: S-325.1
test('docs-only draft route skips only workspace setup and optional warm build', () => {
  const preflight = ciPr.jobs.preflight;
  const docsBot = workflow('docs-bot.yml');
  assert.equal(preflight.outputs.docs_only, '${{ steps.draft-route.outputs.docs_only }}');
  const checkout = preflight.steps.find(step => step.uses?.startsWith('actions/checkout@'));
  assert.equal(checkout.with['fetch-depth'], 0, 'the classifier needs the tested merge parents and base tree');
  const route = preflight.steps.find(step => step.id === 'draft-route');
  assert.match(route.run, /scripts\/ci\/draft-pr-route\.mjs/);
  assert.match(route.env.FORCE_CODE_CI, /full-ci/);
  assert.match(route.env.FORCE_CODE_CI, /candidate/);
  assert.equal(route.env.PR_HEAD_SHA, "${{ github.event.pull_request.head.sha || '' }}");

  const routeTest = preflight.steps.find(step => step.name === 'Test draft route before workspace setup');
  const pnpmSetup = preflight.steps.find(step => step.uses?.startsWith('pnpm/action-setup@'));
  const nodeSetup = preflight.steps.find(step => step.uses?.startsWith('actions/setup-node@'));
  const install = preflight.steps.find(step => step.run === 'pnpm install --frozen-lockfile');
  const depsLint = preflight.steps.find(step => step.name === 'Check Single Version Policy (versions + format)');
  const regression = preflight.steps.find(step => step.name === 'Run CI workflow and affected-selection regression tests');
  assert.ok(routeTest);
  assert.ok(preflight.steps.indexOf(routeTest) < preflight.steps.indexOf(pnpmSetup));
  for (const step of [pnpmSetup, nodeSetup, install, depsLint, regression]) {
    assert.equal(step.if, "steps.draft-route.outputs.docs_only != 'true'", `${step.name ?? step.uses} skips only for the verified docs route`);
  }

  const warm = ciPr.jobs['warm-build'];
  assert.ok([].concat(warm.needs).includes('preflight'));
  assert.match(warm.if, /needs\.preflight\.outputs\.docs_only != 'true'/);
  assert.ok(!ciPr.jobs['affected-gate'].needs.includes('warm-build'), 'the warm build stays outside the required gate');
  assert.ok(!ciPr.jobs['ci-evidence'].needs.includes('warm-build'), 'the warm build stays outside required evidence');

  for (const job of ['preflight', 'build-tools', 'e2e-test-plan', 'pr-test-plan-comment', 'affected-check-zone-plan', 'affected-lint', 'affected-gate', 'ci-evidence']) {
    assert.ok(ciPr.jobs[job], `${job} remains present for docs-only changes`);
  }
  assert.ok(docsBot.on.pull_request, 'Docs Bot remains an independent pull-request workflow');
  assert.ok(ciPr.jobs['affected-gate'].needs.includes('preflight'));
  assert.ok(ciPr.jobs['ci-evidence'].needs.includes('affected-gate'));
  assert.ok(ciPr.on.merge_group, 'merge-group runs remain configured');
});

test('optional advisory lanes split exact type-check scope across existing shard consumers', () => {
  const plan = ciPr.jobs['advisory-test-plan'];
  const lanePlan = plan.steps.find(step => step.name === 'Plan exact advisory lanes');
  const checks = ciPr.jobs['advisory-checks'];
  const runner = checks.steps.find(step => step.name === 'Run lane type-check and every assigned exact unit/CLI shard');

  assert.ok(lanePlan, 'advisory lane matrix is planned from the validated affected selection');
  assert.match(lanePlan.run, /run-affected-advisory\.mjs plan-lanes/);
  assert.equal(checks.strategy['fail-fast'], false);
  assert.match(checks.strategy.matrix, /needs\.advisory-test-plan\.outputs\.checks_matrix/);
  assert.ok(runner, 'each existing runner executes its assigned checks');
  assert.match(runner.run, /run-affected-advisory\.mjs/);
  assert.equal(runner.env.ADVISORY_LANE, '${{ matrix.lane }}');
  assert.equal(runner.env.RUN_TYPE_CHECK, undefined, 'type-check scope is derived and partitioned from the exact selection, not a lane boolean');
  assert.ok(!ciPr.jobs['affected-gate'].needs.includes('advisory-checks'), 'advisory feedback remains outside the required gate');
});

// case: S-262.25
test('PR affected gate is an always-running SHA-bound check independent of shadow jobs', () => {
  const gate = ciPr.jobs['affected-gate'];
  assert.ok(gate, 'the required-check candidate must have a stable job id');
  assert.equal(gate.name, 'PR gate / Affected');
  assert.equal(gate.if, 'always()');
  assert.ok(ciPr.jobs['ci-evidence'].needs.includes('affected-gate'), 'the required gate stays in CI evidence');
  assert.deepEqual(gate.needs, [
    'pr-structure', 'preflight', 'build-tools', 'workspace-standards', 'affected-lint', 'affected-release-preflight', 'build', 'checks', 'affected-tests', 'affected-cli-qa', 'qa-case-validation', 'internal-tool-tests', 'e2e-test-plan',
    'affected-test-plan',
    'affected-check-zone-plan',
    'affected-e2e-prepare', 'affected-e2e-docker', 'affected-e2e-auth', 'affected-e2e-oauth',
    'launcher-v2-contracts', 'launcher-e2e',
  ]);
  const prStructure = ciPr.jobs['pr-structure'];
  assert.ok(prStructure, 'fast PR structure preflight must exist');
  assert.equal(prStructure.name, 'Preflight / PR structure');
  assert.deepEqual(prStructure.permissions, { contents: 'read', 'pull-requests': 'read' });
  assert.ok(prStructure.steps.every((step) => step.if === "github.event_name == 'pull_request'"),
    'PR structure steps must run only on pull_request so merge_group passes without PR payload');
  const checkoutStep = prStructure.steps.find((step) => step.uses?.startsWith('actions/checkout@'));
  assert.match(checkoutStep.with['sparse-checkout'], /tools\/kb-devkit\/internal\/checks/,
    'sparse checkout must include check-result env marker read at import time');
  const validateStep = prStructure.steps.find((step) => typeof step.run === 'string' && step.run.includes('validate-pr-description.mjs'));
  assert.ok(validateStep, 'pr-structure must invoke validate-pr-description.mjs');
  assert.match(validateStep.run, /gh api "repos\/\$\{GITHUB_REPOSITORY\}\/pulls\/\$\{PR_NUMBER\}"/,
    'pr-structure must fetch live PR metadata so reruns work after description edits');
  for (const rootJob of ['preflight', 'e2e-test-plan', 'build-tools', 'candidate-verification']) {
    assert.ok([].concat(ciPr.jobs[rootJob].needs).includes('pr-structure'), `${rootJob} must wait for pr-structure`);
  }
  const structureReportIndex = gate.steps.findIndex((step) => step.name === 'Report PR structure preflight failure');
  const zonePlannerReportIndex = gate.steps.findIndex((step) => step.name === 'Report affected zone planner failure');
  const shardCoverageIndex = gate.steps.findIndex((step) => step.name === 'Verify complete affected test shard coverage');
  assert.ok(structureReportIndex >= 0 && structureReportIndex < zonePlannerReportIndex,
    'PR structure preflight failure must be reported before zone planner failure');
  assert.match(gate.steps[zonePlannerReportIndex].if, /needs\.pr-structure\.result == 'success'/,
    'planner failure step must stay quiet when pr-structure failed');
  assert.match(gate.steps[shardCoverageIndex].if, /needs\.pr-structure\.result == 'success'/,
    'shard coverage step must stay quiet when pr-structure failed');
  assert.ok(ciPr.jobs['ci-evidence'].needs.includes('pr-structure'), 'ci-evidence must include pr-structure');
  assert.ok(!ciPr.on.pull_request.types.includes('edited'),
    'editing PR text must not cancel running CI builds');

  const standards = ciPr.jobs['workspace-standards'];
  assert.deepEqual(standards.permissions, { contents: 'read', 'pull-requests': 'read' });
  assert.ok(standards.steps.some((step) => step.name === 'Refresh live PR metadata for standards validation'
    && step.if === "github.event_name == 'pull_request'"
    && step.run.includes('LIVE_PR_EVENT_PATH=$RUNNER_TEMP/pr-event.json')),
    'workspace-standards must refresh live PR metadata on pull_request reruns');
  assert.equal(standards.name, 'Quality / Workspace standards');
  assert.deepEqual(standards.needs, ['preflight', 'build-tools']);
  assert.equal(standards.if, "needs.preflight.outputs.docs_only != 'true'");
  const standardsCacheRootIndex = standards.steps.findIndex(step => step.id === 'standards-cache-root');
  const standardsCacheIndex = standards.steps.findIndex(step => step.name === 'Cache standards prerequisite build outputs (GitHub cache)');
  const standardsPrereqIndex = standards.steps.findIndex(step => step.name === 'Build standards check prerequisites');
  const standardsRunIndex = standards.steps.findIndex(step => step.name === 'Run fast workspace standards checks');
  assert.ok(standardsCacheRootIndex >= 0 && standardsCacheRootIndex < standardsCacheIndex, 'standards cache root resolves before actions/cache');
  assert.ok(standardsCacheIndex < standardsPrereqIndex && standardsPrereqIndex < standardsRunIndex, 'GitHub cache restores before prerequisite build and workspace standards checks');
  const standardsCacheStep = standards.steps[standardsCacheIndex];
  assert.equal(standardsCacheStep.uses, 'actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9');
  assert.match(standardsCacheStep.with.path, /steps\.standards-cache-root\.outputs\.path \}\}\/objects/);
  assert.match(standardsCacheStep.with.path, /steps\.standards-cache-root\.outputs\.path \}\}\/tasks/);
  assert.match(standardsCacheStep.with.key, /hashFiles\('pnpm-lock\.yaml', 'devkit\.yaml', 'core\/platform\/\*\*'/);
  assert.ok(standardsCacheStep.with['restore-keys'], 'standards GitHub cache defines a restore-keys prefix');
  assert.doesNotMatch(JSON.stringify(standards), /KB_DEVKIT_REMOTE_CACHE_/, 'workspace-standards must never call Yandex Cloud remote cache');
  assert.equal(
    standards.steps[standardsPrereqIndex].run,
    './tools/kb-devkit/kb-devkit run build --packages @kb-labs/core-platform,@kb-labs/core-discovery,@kb-labs/core-workspace,@kb-labs/core-project-registry,@kb-labs/core-runtime,@kb-labs/plugin-contracts,@kb-labs/studio-plugin-tools,@kb-labs/shared-http,@kb-labs/adapters-fs,@kb-labs/workflow-contracts,@kb-labs/studio-data-client,@kb-labs/studio-federation',
  );
  assert.equal(
    standards.steps[standardsRunIndex].run,
    'GITHUB_EVENT_PATH="${LIVE_PR_EVENT_PATH:-$GITHUB_EVENT_PATH}" ./tools/kb-devkit/kb-devkit check --exclude ci-clean-machine-lanes,go-module-suite,adapter-manifest,plugin-cli-test-policy,plugin-package-exports,plugin-package-identity',
  );
  for (const shadow of ['full-unit-tests', 'full-dist-for-devkit-build', 'devkit-checks', 'baseline-delta']) {
    assert.ok(!gate.needs.includes(shadow), `${shadow} stays outside the independent gate`);
  }
  assert.equal(ciPr.env.KB_DEVKIT_BASE_REF,
    "${{ github.event_name == 'merge_group' && format('{0}...{1}', github.event.merge_group.base_sha, github.sha) || format('{0}^1...{0}', github.sha) }}",
    'PR affected selection uses the tested merge first parent; merge groups use their immutable queue base');
  const verify = gate.steps.find((step) => step.name === 'Verify tested SHA and summarize affected scope');
  assert.equal(verify.env.EXPECTED_SHA, '${{ github.sha }}');
  assert.equal(verify.env.PR_STRUCTURE_RESULT, '${{ needs.pr-structure.result }}');
  assert.equal(verify.env.EXPECTED_BASE_SHA, '${{ needs.e2e-test-plan.outputs.effective_base }}');
  assert.equal(verify.env.QA_CASES_CHANGED, '${{ needs.e2e-test-plan.outputs.qa_cases_changed }}');
  assert.equal(verify.env.QA_CASE_VALIDATION_RESULT, '${{ needs.qa-case-validation.result }}');
  assert.match(verify.run, /affected-pr-gate\.mjs/);
  const gateScript = readFileSync(join(root, 'scripts/ci/affected-pr-gate.mjs'), 'utf8');
  assert.match(gateScript, /SHA mismatch/);
  assert.match(gateScript, /missing/);
  assert.match(gateScript, /skipped/);
  assert.deepEqual(ciPr.on.merge_group.types, ['checks_requested']);
  assert.equal(gate.steps[0].with['fetch-depth'], 0, 'a grouped base may precede the immediate parent');
  const planner = ciPr.jobs['e2e-test-plan'];
  assert.equal(planner.outputs.effective_base, '${{ steps.source.outputs.effective_base }}');
  assert.equal(planner.outputs.qa_cases_changed, '${{ steps.matrix.outputs.qa_cases_changed }}');
  const build = ciPr.jobs.build;
  assert.deepEqual(build.needs, 'build-tools', 'case-only validation does not start the package build job');
  assert.doesNotMatch(build.if, /qa_cases_changed/);
  const qaJob = ciPr.jobs['qa-case-validation'];
  assert.deepEqual(qaJob.needs, ['e2e-test-plan'], 'case validation uses only the full diff plan');
  assert.match(qaJob.if, /qa_cases_changed == 'true'/);
  const qaStep = qaJob.steps.find(step => step.name === 'Validate QA cases and test claims');
  assert.match(qaStep.run, /qa-case-validation\.mjs/);
  assert.match(qaStep.run, /set -euo pipefail/, 'qa-case-validation must not swallow exit code through tee');
  assert.match(ciPr.jobs['affected-check-zone-plan'].steps.find(step => step.id === 'plan').run, /set -euo pipefail/, 'affected-check-zone-plan must not swallow exit code through tee');
  assert.ok(!qaJob.steps.some(step => step.uses?.startsWith('pnpm/action-setup@') || step.run?.includes('pnpm install') || step.run?.includes('kb-devkit run build')),
    'the lightweight validator must not install pnpm or build adapters/CLI');
  const sourceRunner = readFileSync(join(root, 'scripts/ci/qa-case-validation.mjs'), 'utf8');
  assert.match(sourceRunner, /plugins\/qa\/src\/core\/cases\/catalog\.ts/);
  assert.match(sourceRunner, /plugins\/qa\/src\/core\/cases\/claims\.ts/);
  assert.match(sourceRunner, /plugins\/qa\/src\/core\/cases\/release-claim-baseline\.ts/);
  assert.doesNotMatch(sourceRunner, /@kb-labs\/sdk|cli-bin|adapters-/);
  assert.equal(planner.steps.find(step => step.name === 'Record tested E2E source').id, 'source');
  assert.equal(planner.steps.find(step => step.id === 'resolve-zones').env?.KB_DEVKIT_BASE_REF, undefined,
    'the E2E plan must use the same complete range as affected build and tests');
  assert.deepEqual(planner.permissions, { contents: 'read' });
  assert.match(planner.steps.find(step => step.uses?.startsWith('actions/upload-artifact@')).with.path, /e2e-test-plan\.md/);
  const comment = ciPr.jobs['pr-test-plan-comment'];
  assert.equal(comment.needs, 'e2e-test-plan');
  assert.equal(comment.if, "github.event_name == 'pull_request' && github.event.pull_request.head.repo.fork == false");
  assert.deepEqual(comment.permissions, { 'pull-requests': 'write' });
  assert.equal(comment.steps.length, 2);
  assert.match(comment.steps[0].uses, /^actions\/download-artifact@/);
  assert.deepEqual(comment.steps[0].with, { name: 'e2e-test-plan', path: '.ci' });
  assert.match(comment.steps[1].uses, /^actions\/github-script@/);
  assert.match(comment.steps[1].with.script, /readFileSync\('\.ci\/e2e-test-plan\.md'/);
  assert.ok(!gate.needs.includes('release-build-preflight'),
    'the gate must not wait for the unconditional shadow preflight');
  const release = ciPr.jobs['affected-release-preflight'];
  assert.equal(release.needs, 'e2e-test-plan');
  assert.match(release.if, /full-ci/);
  assert.match(release.if, /release_preflight_required == 'true'/);
  assert.equal(release.steps.find((step) => step.uses?.includes('release-build-preflight')).with['commit-sha'], '${{ github.sha }}');
  assert.deepEqual(ciPr.jobs['affected-tests'].needs, ['build-tools', 'build', 'affected-test-plan']);
  assert.equal(ciPr.jobs['affected-tests'].if, "github.event_name == 'merge_group' || contains(github.event.pull_request.labels.*.name, 'full-ci')");
  assert.equal(ciPr.jobs['affected-tests'].strategy['fail-fast'], false);
  assert.equal(ciPr.jobs['affected-tests'].strategy.matrix, '${{ fromJSON(needs.affected-test-plan.outputs.test_matrix) }}');
  assert.ok(!ciPr.jobs['affected-tests'].needs.includes('full-dist-for-devkit-build'));
  for (const id of ['build', 'affected-tests']) {
    const cache = ciPr.jobs[id].steps.find((step) => step.uses === './.github/actions/devkit-cas');
    assert.ok(cache, `${id} must restore the shared devkit CAS`);
    assert.equal(cache.with.namespace, 'pr-affected-${{ github.run_id }}-${{ github.run_attempt }}');
    assert.equal(cache.with.mode, id === 'build' ? 'read-write' : 'read-only');
    assert.equal(
      cache.with['restore-trusted-master'],
      id === 'build' ? "${{ github.event_name == 'merge_group' && 'true' || 'false' }}" : 'false',
      id === 'build' ? 'only merge-group build may restore the trusted seed' : 'test jobs must not import trusted cached test results',
    );
  }
  assert.ok(ciPr.jobs['affected-cli-qa'].steps.some((step) => /qa cases validate/.test(step.run ?? '')));
  const qa = ciPr.jobs['affected-cli-qa'].steps.find((step) => /qa cases validate/.test(step.run));
  assert.match(qa.run, /--packages @kb-labs\/cli-bin/);
  assert.match(qa.run, /pnpm --filter @kb-labs\/qa build:cli/);
  assert.match(qa.run, /export KB_HOME=/);
  assert.doesNotMatch(qa.run, /GITHUB_ENV/, 'the temporary QA project home must not leak into later test processes');
  assert.match(qa.run, /pnpm kb project add/);
  const toolInstall = ciPr.jobs['affected-tests'].steps.find((step) => step.name === 'Install Go tools');
  assert.match(toolInstall.run, /cp tools-bin\/kb-dev tools\/kb-dev\/kb-dev/,
    'shared testing helpers need the kb-dev executable in addition to kb-devkit');
  const cliBuild = qa.run.split('\n')[0];
  assert.match(ciPr.jobs['affected-cli-qa'].if, /merge_group/);
  assert.match(ciPr.jobs['affected-cli-qa'].if, /full-ci/);
  assert.deepEqual(ciPr.jobs['affected-cli-qa'].needs, ['build-tools', 'build']);
  assert.ok(ciPr.jobs['affected-cli-qa'].steps.some((step) => step.uses === './.github/actions/devkit-cas' && step.with.mode === 'read-only'));
  assert.doesNotMatch(cliBuild, /--no-cache/, 'CLI build reuses verified CAS outputs');
  const affectedRun = ciPr.jobs['affected-tests'].steps.find((step) => /Run affected unit and CLI tests/.test(step.name));
  assert.match(affectedRun.run, /affected-test-shards\.mjs run/);
  assert.doesNotMatch(affectedRun.run, /--no-cache/, 'affected tests reuse the build job CAS');
  const planJob = ciPr.jobs['affected-test-plan'];
  assert.equal(planJob.if, "github.event_name == 'merge_group' || contains(github.event.pull_request.labels.*.name, 'full-ci')");
  assert.deepEqual(planJob.needs, ['build-tools', 'e2e-test-plan']);
  assert.equal(ciPr.jobs['affected-tests'].if, planJob.if, 'ordinary PRs must not queue test shard jobs');
  assert.equal(gate.steps.find(step => /Verify tested SHA/.test(step.name)).env.TEST_PLAN_RESULT, '${{ needs.affected-test-plan.result }}');
  assert.match(readFileSync(join(root, 'scripts/ci/affected-test-shards.mjs'), 'utf8'), /testCliPackages/);
  assert.match(readFileSync(join(root, 'tools/kb-devkit/cmd/affected.go'), 'utf8'), /"testCliPackages": testCliPackages/,
    'affected --json exposes the registered CLI task package selection');
  assert.match(readFileSync(join(root, '.devkit/affected.sh'), 'utf8'), /git diff --name-only --no-renames/,
    'build and run selectors preserve both sides of renames from the same tested diff');
  assert.match(readFileSync(join(root, '.devkit/affected.sh'), 'utf8'), /filter-ci-only-affected-paths\.mjs/,
    'the selector must filter only explicitly classified CI/docs-only paths');
  assert.match(qa.run, /export KB_PLATFORM_ADAPTERS=builtin/,
    'standalone CLI QA validation uses built-in adapters instead of hardcoded workspace adapters');
  assert.doesNotMatch(cliBuild, /@kb-labs\/adapters-/,
    'affected-cli-qa must not hardcode workspace adapter packages');
});

test('PR heavy suites stay opt-in except targeted perimeter E2E on pull_request', () => {
  for (const id of ['affected-release-preflight', 'affected-e2e-oauth', 'launcher-e2e']) {
    assert.match(ciPr.jobs[id].if, /full-ci/, `${id} must not consume runners in ordinary PR or merge-group runs`);
  }
  for (const id of ['affected-e2e-prepare', 'affected-e2e-docker', 'affected-e2e-auth']) {
    assert.match(ciPr.jobs[id].if, /github\.event_name == 'pull_request'/, `${id} must never run on merge_group`);
    assert.match(ciPr.jobs[id].if, /full-ci/, `${id} keeps full-ci selection`);
    assert.match(ciPr.jobs[id].if, /perimeter_/, `${id} auto-runs for critical perimeter PRs`);
  }
  assert.match(ciPr.jobs['affected-gate'].steps.find(step => /Verify tested SHA/.test(step.name)).env.FULL_CI, /full-ci/);
  const gateEnv = ciPr.jobs['affected-gate'].steps.find(step => /Verify tested SHA/.test(step.name)).env;
  assert.match(gateEnv.FULL_EXECUTION, /merge_group/);
  assert.match(gateEnv.BUILD_TOOLS_RESULT, /needs.build-tools.result/);
  assert.match(gateEnv.WORKSPACE_STANDARDS_RESULT, /needs.workspace-standards.result/);
  assert.match(gateEnv.LINT_RESULT, /needs.affected-lint.result/);
  assert.equal(gateEnv.EVENT_NAME, '${{ github.event_name }}');
  assert.equal(gateEnv.DOCS_ONLY, '${{ needs.preflight.outputs.docs_only }}');
  assert.equal(gateEnv.PERIMETER_AUTO_E2E, '${{ needs.e2e-test-plan.outputs.perimeter_auto_e2e }}');
  assert.equal(gateEnv.PERIMETER_GENERIC, '${{ needs.e2e-test-plan.outputs.perimeter_generic }}');
  assert.equal(gateEnv.PERIMETER_HAS_AUTH, '${{ needs.e2e-test-plan.outputs.perimeter_has_auth }}');
  for (const id of ['build', 'checks', 'affected-tests']) {
    assert.match(ciPr.jobs[id].if, /merge_group/);
    assert.match(ciPr.jobs[id].if, /full-ci/);
  }
  assert.match(ciPr.jobs['affected-test-plan'].if, /merge_group/);

  const nightly = workflow('e2e-platform.yml');
  const suites = nightly.jobs.e2e.strategy.matrix.suite;
  assert.ok(suites.includes('mind'), 'nightly retains mind integration coverage moved from the affected PR lane');
  assert.ok(suites.includes('rest-api'), 'nightly retains REST API integration coverage moved from the affected PR lane');
  const master = workflow('ci.yml');
  assert.ok(master.jobs['launcher-e2e'], 'kb-create Verdaccio Go shards remain available in manually requested full CI');
});

// case: S-261.12
test('master push defers only checks that nightly runs on the same recorded SHA', () => {
  const master = workflow('ci.yml');
  const nightly = workflow('nightly-user-journey.yml');

  const fullJobCondition = "github.event_name == 'workflow_dispatch' || inputs.run-full == true || (github.event_name == 'push' && (startsWith(github.ref, 'refs/heads/rc/') || startsWith(github.ref, 'refs/heads/release/')))";
  for (const id of ['release-build-preflight', 'helm-chart-static', 'launcher-v2-contracts', 'build-tools', 'build', 'checks', 'devkit-checks', 'coverage', 'launcher-e2e']) {
    assert.equal(master.jobs[id].if, fullJobCondition, `${id} must remain available to manual full CI, explicit nightly calls, and rc/release pushes`);
  }
  assert.equal(master.jobs.deps.if, undefined, 'dependency hygiene still runs on master push');
  assert.ok(master.on.workflow_call, 'the same full CI contract must be reusable by nightly');
  assert.equal(master.on.workflow_call.inputs['checkout-ref'].type, 'string');
  assert.equal(master.on.workflow_call.inputs['checkout-ref'].required, true);
  assert.equal(master.on.workflow_call.inputs['run-full'].type, 'boolean');
  assert.equal(master.on.workflow_call.inputs['run-full'].required, true);
  assert.equal(master.env.CI_SOURCE_SHA, '${{ inputs.checkout-ref || github.sha }}');
  assert.equal(master.jobs['build-tools'].with['checkout-ref'], '${{ inputs.checkout-ref || github.sha }}');
  assert.equal(master.jobs['launcher-e2e'].with['checkout-ref'], '${{ inputs.checkout-ref || github.sha }}');
  const launcher = workflow('reusable-master-launcher-e2e.yml');
  assert.equal(master.jobs['launcher-e2e'].uses, './.github/workflows/reusable-master-launcher-e2e.yml');
  assert.equal(master.jobs['launcher-e2e'].needs.length, 2, 'the source-built shards must use this run’s dist and Go-tool artifacts');
  assert.equal(launcher.on.workflow_call.inputs['checkout-ref'].type, 'string');
  assert.equal(launcher.on.workflow_call.inputs['checkout-ref'].required, true);
  const launcherJob = launcher.jobs['launcher-e2e'];
  assert.equal(launcherJob['timeout-minutes'], 60);
  assert.deepEqual(launcherJob.strategy.matrix.shard, ['core-a', 'core-b', 'journeys', 'lifecycle']);
  assert.equal(launcherJob.env.KB_CREATE_OFFLINE, '1');
  assert.equal(launcherJob.steps.find((step) => step.uses?.startsWith('actions/checkout@')).with.ref, '${{ inputs.checkout-ref }}');
  assert.equal(launcherJob.steps.find((step) => step.uses?.startsWith('actions/download-artifact@')
    && step.with?.name === 'go-tools').with.path, 'tools-bin/');
  assert.ok(launcherJob.steps.some((step) => step.uses?.startsWith('actions/download-artifact@')
    && step.with?.name === 'dist'), 'launcher shards consume the already-built workspace artifact');
  assert.ok(!launcherJob.steps.some((step) => /kb-devkit run build/.test(step.run ?? '')),
    'launcher shards must not rebuild the workspace');
  assert.equal(launcherJob.steps.find((step) => step.name === 'Run kb-create e2e via devkit').env.NPM_CONFIG_REGISTRY,
    'http://localhost:4873');
  assert.equal(launcherJob.steps.find((step) => step.name === 'Run kb-create e2e via devkit').env.KB_REGISTRY_URL,
    'http://localhost:4873');
  assert.equal(launcherJob.steps.find((step) => step.name === 'Test curl installer entrypoint').run,
    'bash tools/kb-create/install_test.sh');
  assert.match(launcherJob.steps.find((step) => step.name === 'Run kb-create e2e via devkit').run,
    /go test -v -race -count=1 -run "\$E2E_RUN" \.\/v2\/e2e\/\.\.\. \.\/v2\/journey\/\.\.\./);
  const shardSelectors = launcherJob.steps.find((step) => step.name === 'Run kb-create e2e via devkit').env.E2E_RUN;
  for (const selector of ['^TestV2(CompatibilityFailureIsRejectedBeforeArtifactExecution|NetworkFailureIsReportedBeforePnpmMutation)$',
    '^TestV2ToolchainFailureIsActionableForNodeAndPnpm$',
    '^Test(OfflineApplyCompletesPluginAndWorkflowReadyPath|TransportMatrixUsesOneResolvedPluginWorkflowPath)$',
    '^TestOffline(LifecycleUsesReceiptSnapshotsForUpdateRollbackAndUninstall|UpdateFailureRestoresPreviousReceiptAndPackageState)$']) {
    assert.ok(shardSelectors.includes(selector), `launcher shards retain ${selector}`);
  }
  const checks = master.jobs.checks;
  const shipped = checks.steps.find((step) => step.name === 'Run ${{ matrix.task }} (shipped lane)');
  const fullNightly = checks.steps.find((step) => step.name === 'Run ${{ matrix.task }} (full nightly scope)');
  assert.equal(shipped.if, "github.event_name == 'workflow_dispatch' && inputs.run-full != true && (matrix.task == 'test' || matrix.task == 'test:cli')");
  assert.equal(shipped.run, './tools/kb-devkit/kb-devkit run ${{ matrix.task }} --lane shipped --no-cache');
  assert.equal(fullNightly.if, "(inputs.run-full == true || (github.event_name == 'push' && (startsWith(github.ref, 'refs/heads/rc/') || startsWith(github.ref, 'refs/heads/release/')))) && (matrix.task == 'test' || matrix.task == 'test:cli')");
  assert.equal(fullNightly.run, './tools/kb-devkit/kb-devkit run ${{ matrix.task }} --no-cache');
  assert.doesNotMatch(fullNightly.run, /--lane/);
  assert.ok(devkit.tasks.test.some((task) => task.categories?.includes('internal-tool')),
    'the complete test task scope includes internal-tool packages');
  assert.equal(nightly.jobs['master-ci'].uses, './.github/workflows/ci.yml');
  assert.equal(nightly.jobs['master-ci'].with['checkout-ref'], '${{ github.sha }}');
  assert.equal(nightly.jobs['master-ci'].with['run-full'], true);
  assert.equal(nightly.jobs['master-smoke'].uses, './.github/workflows/master-smoke.yml');
  assert.equal(nightly.jobs['master-smoke'].with['checkout-ref'], '${{ github.sha }}');
  for (const id of ['installer', 'platform-e2e', 'master-ci', 'master-smoke']) {
    assert.ok(nightly.jobs.report.needs.includes(id), `nightly report must fail closed on ${id}`);
  }
  const reportSteps = nightly.jobs.report.steps;
  const scorecard = reportSteps.find((step) => step.name === 'Generate kb-journey audit and Release Readiness Scorecard');
  assert.equal(scorecard.env.MASTER_CI_RESULT, '${{ needs.master-ci.result }}');
  assert.match(scorecard.run, /sourceSha/);
  assert.match(scorecard.run, /if \(!report\.passed\)/);
  const reportArtifact = reportSteps.find((step) => step.uses?.startsWith('actions/upload-artifact@')
    && step.with?.name === 'nightly-user-journey-${{ github.run_id }}');
  assert.equal(reportArtifact.with['include-hidden-files'], true, 'the .journey report and evidence files must be archived');
  assert.equal(nightly.on.push, undefined);
  const smoke = workflow('master-smoke.yml');
  assert.equal(smoke.on.push, undefined, 'the full local smoke is scheduled from nightly after its coverage is transferred');
  assert.ok(Object.hasOwn(smoke.on, 'workflow_call') && Object.hasOwn(smoke.on, 'workflow_dispatch'));
});

// case: S-261.12
test('verification-branch nightly creates evidence without writing GitHub issues', () => {
  const nightly = workflow('nightly-user-journey.yml');
  const reportSteps = nightly.jobs.report.steps;
  const scorecard = reportSteps.find((step) => step.name === 'Generate kb-journey audit and Release Readiness Scorecard');

  assert.ok(scorecard, 'report generation still runs for a verification branch');
  assert.doesNotMatch(scorecard.run, /sync_issues|GITHUB_TOKEN/);
  assert.deepEqual(nightly.permissions, { contents: 'read', actions: 'read' });
});

// case: S-262.25
test('PR affected E2E supports full-ci opt-in and targeted perimeter auto-E2E', () => {
  const plan = ciPr.jobs['e2e-test-plan'];
  assert.ok(plan.outputs?.generic && plan.outputs?.has_auth && plan.outputs?.has_oauth && plan.outputs?.has_launcher && plan.outputs?.launcher_contracts_required && plan.outputs?.release_preflight_required
    && plan.outputs?.perimeter_auto_e2e && plan.outputs?.perimeter_generic && plan.outputs?.perimeter_has_auth,
  'the validated plan exposes its selected and perimeter E2E scope');
  const launcherContracts = ciPr.jobs['launcher-v2-contracts'];
  assert.equal(launcherContracts.if, "needs.e2e-test-plan.outputs.launcher_contracts_required == 'true'");
  const matrixSelector = plan.steps.find(step => step.name === 'Create same-run E2E selection');
  assert.match(matrixSelector.run, /selectLauncherContracts\(plan\)/);
  assert.match(matrixSelector.run, /launcher_contracts_required=/);
  assert.equal(ciPr.jobs['affected-gate'].steps.find(step => step.name === 'Verify tested SHA and summarize affected scope').env.SELECTED_LAUNCHER_CONTRACTS,
    '${{ needs.e2e-test-plan.outputs.launcher_contracts_required }}');
  for (const id of ['affected-e2e-prepare', 'affected-e2e-docker', 'affected-e2e-auth', 'affected-e2e-oauth']) {
    const job = ciPr.jobs[id];
    assert.ok(job, `${id} must be part of the PR run`);
    assert.ok(!String(job.if ?? '').includes("github.event_name == 'workflow_run'"));
  }
  assert.equal(ciPr.jobs['affected-e2e-prepare'].with['checkout-ref'], '${{ github.sha }}');
  assert.equal(ciPr.jobs['affected-e2e-prepare'].with['cache-mode'], 'off');
  assert.match(ciPr.jobs['affected-e2e-prepare'].if, /has_oauth/);
  assert.match(ciPr.jobs['affected-e2e-oauth'].if, /full-ci/);
  assert.match(ciPr.jobs['launcher-e2e'].if, /has_launcher/);
  const launcherGate = ciPr.jobs['launcher-e2e'].steps.find((step) => step.name === 'Apply E2E zone gate');
  assert.equal(launcherGate.env.LAUNCHER_CHANGED, '${{ needs.e2e-test-plan.outputs.launcher_changed }}');
  assert.match(launcherGate.run, /LAUNCHER_CHANGED === "true" \|\| selected/);
  assert.match(launcherGate.run, /Invalid launcher change selector/);
});

// case: S-262.25
test('PR affected selector rejects malformed plans and retains auth, OAuth and launcher scope', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, readFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const dir = mkdtempSync(join(tmpdir(), 'pr-e2e-plan-'));
  try {
    mkdirSync(join(dir, '.ci'));
    symlinkSync(join(root, 'e2e'), join(dir, 'e2e'));
    symlinkSync(join(root, 'scripts'), join(dir, 'scripts'));
    const output = join(dir, 'output');
    const script = ciPr.jobs['e2e-test-plan'].steps.find((step) => step.name === 'Create same-run E2E selection').run;
    const run = (selected, changes = []) => {
      writeFileSync(join(dir, '.ci/e2e-test-plan.json'), JSON.stringify({ selected, changes, warnings: [] }));
      writeFileSync(output, '');
      return spawnSync('bash', ['-e', '-c', script], { cwd: dir, env: { ...process.env, GITHUB_OUTPUT: output }, encoding: 'utf8' });
    };
    assert.equal(run([]).status, 0);
    assert.match(readFileSync(output, 'utf8'), /generic=\[\]\nhas_auth=false\nhas_oauth=false\nhas_launcher=false\nlauncher_changed=false\nqa_cases_changed=false\nlauncher_contracts_required=false\nrelease_preflight_required=false\nperimeter_auto_e2e=false\nperimeter_generic=\[\]\nperimeter_has_auth=false/);
    assert.equal(run([], [{ paths: ['services/host/src/index.ts'] }]).status, 0);
    assert.match(readFileSync(output, 'utf8'), /perimeter_auto_e2e=true\nperimeter_generic=\["gateway","services"\]\nperimeter_has_auth=true/);
    assert.equal(run([{ runner: 'docker', suites: ['e2e-auth', 'e2e-oauth'] }]).status, 0);
    assert.match(readFileSync(output, 'utf8'), /has_auth=true\nhas_oauth=true/);
    assert.equal(run([{ runner: 'launcher', suites: ['e2e-kb-create'] }]).status, 0);
    assert.match(readFileSync(output, 'utf8'), /has_launcher=true/);
    assert.equal(run([], [{ paths: ['tools/kb-dev/moved.go', 'elsewhere/moved.go'] }]).status, 0);
    assert.match(readFileSync(output, 'utf8'), /launcher_changed=true/);
    assert.match(readFileSync(output, 'utf8'), /launcher_contracts_required=true/);
    assert.equal(run([], [{ paths: ['docs/qa/scenarios/S-262-journey-batch-on-github.md'] }]).status, 0);
    assert.match(readFileSync(output, 'utf8'), /qa_cases_changed=true/);
    for (const path of ['docs/qa/scenarios/PC-001-clean-install.md', 'docs/qa/scenarios/new-case.md', 'docs/qa/scenarios/README.md']) {
      assert.equal(run([], [{ paths: [path] }]).status, 0, `${path} must schedule case validation`);
      assert.match(readFileSync(output, 'utf8'), /qa_cases_changed=true/);
    }
    assert.equal(run([], [{ paths: ['docs/qa/scenarios/nested/new-case.md'] }]).status, 0);
    assert.match(readFileSync(output, 'utf8'), /qa_cases_changed=false/);
    const launcherGate = ciPr.jobs['launcher-e2e'].steps.find((step) => step.name === 'Apply E2E zone gate');
    const runLauncherGate = (selected, launcherChanged) => {
      writeFileSync(join(dir, '.ci/e2e-test-plan.json'), JSON.stringify({ selected, changes: [], warnings: [] }));
      writeFileSync(output, '');
      return spawnSync('bash', ['-e', '-c', launcherGate.run], {
        cwd: dir,
        env: { ...process.env, GITHUB_OUTPUT: output, LAUNCHER_CHANGED: String(launcherChanged) },
        encoding: 'utf8',
      });
    };
    assert.equal(runLauncherGate([], false).status, 0);
    assert.equal(readFileSync(output, 'utf8'), 'run=false\n');
    assert.equal(runLauncherGate([], true).status, 0);
    assert.equal(readFileSync(output, 'utf8'), 'run=true\n', 'launcher path changes must run the full launcher suite');
    assert.equal(runLauncherGate([{ runner: 'launcher' }], false).status, 0);
    assert.equal(readFileSync(output, 'utf8'), 'run=true\n', 'a selected launcher zone must run the full launcher suite');
    assert.notEqual(runLauncherGate(null, false).status, 0, 'malformed plan must fail instead of passing an empty job');
    assert.equal(run([], [{ paths: ['plugins/example/src/index.ts'] }]).status, 0);
    assert.match(readFileSync(output, 'utf8'), /release_preflight_required=false/);
    for (const path of [
      'plugins/example/package.json', 'pnpm-lock.yaml', 'e2e/auth/spec.ts', 'scripts/release/build.mjs',
      'plugins/release/scripts/candidate-payload.mjs', 'scripts/release-build-preflight.sh', 'scripts/release-candidate-post-build.sh',
      'scripts/prepare-candidate-binaries.sh', '.goreleaser.yaml', '.github/actions/release-build-preflight/action.yml',
      '.github/workflows/release-build-candidate.yml',
    ]) {
      assert.equal(run([], [{ paths: [path] }]).status, 0, `${path} should select release preflight`);
      assert.match(readFileSync(output, 'utf8'), /release_preflight_required=true/);
    }
    assert.notEqual(run([{ runner: 'docker', suites: ['e2e-unknown'] }]).status, 0);
    assert.equal(readFileSync(output, 'utf8'), '');
    assert.notEqual(run([{}]).status, 0);
    assert.notEqual(run([], [{}]).status, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// case: S-262.25
test('checks show their purpose while the E2E sources and tested tasks stay the same', () => {
  const ci = workflow('ci.yml');
  const security = workflow('security.yml');

  for (const pipeline of [ci, ciPr]) {
    assert.equal(pipeline.jobs['build-tools'].name, 'Build');
    assert.equal(pipeline.jobs.checks.name, pipeline === ciPr ? 'Quality / ${{ matrix.zone }}' : '${{ matrix.label }}');
  }
  assert.equal(ci.jobs['devkit-checks'].name, 'Quality / Workspace checks');
  assert.equal(workflow('build-go-tools.yml').jobs.build.name, 'Go tools');
  assert.equal(ci.jobs.coverage.name, 'Quality / TypeScript coverage');
  assert.equal(security.jobs['audit-npm'].name, 'Dependency audit');
  assert.deepEqual(ci.jobs.checks.strategy.matrix.include.map(({ task }) => task), ['lint', 'type-check', 'test', 'test:cli']);
  assert.equal(ciPr.jobs.checks.strategy.matrix, '${{ fromJSON(needs.affected-check-zone-plan.outputs.quality_matrix) }}');
  assert.equal(ciPr.jobs['internal-tool-tests'].if, undefined,
    'internal Go tool tests remain enabled on ordinary PRs');
  assert.equal(ciPr.jobs['internal-tool-tests'].needs, 'build-tools');
  assert.equal(ciPr.jobs['affected-check-zone-plan'].outputs.quality_matrix, '${{ steps.plan.outputs.quality_matrix }}');
  const zonePlanJob = ciPr.jobs['affected-check-zone-plan'];
  assert.equal(zonePlanJob.steps.find(step => /Create fail-closed affected zone plan/.test(step.name)).run.includes('affected-check-zones.mjs plan'), true);
  assert.equal(zonePlanJob.steps.find(step => step.uses?.includes('upload-artifact')).with['if-no-files-found'], 'ignore',
    'a failed planner should not add an artifact-upload error when it produced no plan');
  assert.ok(ciPr.jobs['affected-gate'].needs.includes('affected-check-zone-plan'));
  assert.match(ciPr.jobs['affected-gate'].steps.find(step => /Verify complete affected check zone/.test(step.name)).run, /affected-check-zones\.mjs verify/);
  const zoneGateSteps = ciPr.jobs['affected-gate'].steps;
  const plannerFailure = zoneGateSteps.find(step => step.name === 'Report affected zone planner failure');
  assert.match(plannerFailure.if, /always\(\).*needs\.affected-check-zone-plan\.result != 'success'/);
  assert.match(plannerFailure.run, /Quality \/ Affected zone plan/);
  assert.match(plannerFailure.env.RUN_URL, /actions\/runs\/\$\{\{ github\.run_id \}\}/);
  for (const name of ['Download affected check zone plan', 'Download affected check zone results', 'Verify complete affected check zone results']) {
    assert.match(zoneGateSteps.find(step => step.name === name).if, /always\(\).*needs\.affected-check-zone-plan\.result == 'success'/,
      `${name} must not create secondary artifact errors after planner failure`);
  }
  assert.equal(ciPr.jobs['checks'].needs.includes('build'), true, 'full zone lint/type-check waits for shared build');
  const fastLint = ciPr.jobs['affected-lint'];
  assert.deepEqual(fastLint.needs, ['build-tools', 'affected-check-zone-plan']);
  assert.match(fastLint.if, /^always\(\).*needs\.build-tools\.result == 'success'.*needs\.affected-check-zone-plan\.result == 'success'/,
    'ordinary PR lint must run even though its unrelated test-plan ancestor is skipped');
  assert.match(fastLint.if, /pull_request/);
  assert.match(fastLint.if, /full-ci/);
  assert.ok(!fastLint.needs.includes('build'), 'affected lint must run before and without the TypeScript build');
  assert.equal(fastLint.strategy.matrix, '${{ fromJSON(needs.affected-check-zone-plan.outputs.lint_matrix) }}');
  assert.equal(ciPr.jobs.checks.strategy.matrix, '${{ fromJSON(needs.affected-check-zone-plan.outputs.quality_matrix) }}');
  assert.match(ciPr.jobs.checks.if, /^always\(\).*needs\.build-tools\.result == 'success'.*needs\.build\.result == 'success'.*needs\.affected-check-zone-plan\.result == 'success'/,
    'full quality must bypass skipped unrelated ancestors while still requiring its build and plan');
  assert.equal(fastLint.strategy['max-parallel'], 3);
  assert.equal(ciPr.jobs.checks.strategy['max-parallel'], 3);
  const fastLintStep = fastLint.steps.find(step => /Run zone lint/.test(step.name));
  assert.match(fastLintStep.run, /--packages/);
  assert.match(fastLintStep.run, /--no-cache/);
  assert.equal(fastLintStep.env.KB_DEVKIT_FAST_LINT_WITHOUT_DIST_TYPES, '1');
  const fullLintStep = ciPr.jobs.checks.steps.find(step => /Run zone lint and type-check/.test(step.name));
  assert.match(fullLintStep.run, /type-check/);
  assert.equal(fullLintStep.env.KB_DEVKIT_FAST_LINT_WITHOUT_DIST_TYPES, undefined, 'full lint does not disable the exported-parameter rule');
  assert.ok(fastLint.steps.filter(step => step.if === 'matrix.empty != true').length >= 5,
    'the one empty sentinel skips expensive tool setup and dependency install');
  const fastLogs = fastLint.steps.find(step => step.name === 'Upload DevKit logs for the affected lint zone');
  assert.equal(fastLogs.with.name, 'devkit-logs-affected-lint-${{ matrix.zone }}');
  assert.equal(fastLogs.with['include-hidden-files'], true);
  const fullLogs = ciPr.jobs.checks.steps.find(step => step.name === 'Upload DevKit logs for the quality zone');
  assert.equal(fullLogs.with.name, 'devkit-logs-checks-${{ matrix.zone }}');
  assert.equal(fullLogs.with['include-hidden-files'], true);

  const configUrl = new URL('../../infra/devkit/eslint/node.js', import.meta.url).href;
  const inspectRule = (fast) => {
    const env = { ...process.env };
    if (fast) env.KB_DEVKIT_FAST_LINT_WITHOUT_DIST_TYPES = '1';
    else delete env.KB_DEVKIT_FAST_LINT_WITHOUT_DIST_TYPES;
    const source = `
      const { default: config } = await import(${JSON.stringify(configUrl)});
      const rules = Object.assign({}, ...config.map((entry) => entry.rules ?? {}));
      process.stdout.write(JSON.stringify(rules));
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], { cwd: root, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const fullRules = inspectRule(false);
  const fastRules = inspectRule(true);
  assert.equal(fullRules['kb-labs/no-unused-exported-parameters'], 'error', 'the full lint profile keeps the custom rule enabled');
  assert.equal(fastRules['kb-labs/no-unused-exported-parameters'], 'off', 'the fast no-dist profile disables the unresolved-contract rule');
  assert.deepEqual(
    { ...fullRules, 'kb-labs/no-unused-exported-parameters': 'off' },
    fastRules,
    'the fast profile changes no other ESLint rule',
  );

  assert.equal(ci.name, 'CI');
  assert.equal(ciPr.name, 'CI (PR)');
  assert.deepEqual(workflow('e2e-platform.yml').on.workflow_run.workflows, ['Release Binaries']);
  assert.equal(workflow('e2e-affected.yml').on.workflow_run, undefined,
    'affected E2E is on-demand and does not repeat the PR gate asynchronously');
});

test('internal tools run in their own visible job on their own affected inputs', () => {
  const lane = jobs.filter(([, job]) => devkitTestRuns(job).some((step) => step.run.includes(`--lane ${internalLane[0]}`)));
  assert.equal(lane.length, 1, 'exactly one job runs the internal-tool lane');
  const [id, job] = lane[0];
  assert.notEqual(id, 'full-unit-tests');
  assert.equal(job.name, 'Tests / Internal Go tools');
  const step = devkitTestRuns(job)[0];
  assert.match(step.run, /--affected --diff-only/, 'runs only when the tools inputs changed');
  assert.ok((job.steps ?? []).some((s) => String(s.uses ?? '').startsWith('actions/setup-go@')), 'same Go toolchain setup');
  assert.ok(ciPr.jobs['ci-evidence'].needs.includes(id), 'the lane is part of the CI evidence');
});

// case: S-262.29
test('ordinary PR advisory quality checks consume only the optional warm build and stay outside the required gate', () => {
  const warm = ciPr.jobs['warm-build'];
  const plan = ciPr.jobs['advisory-test-plan'];
  const checks = ciPr.jobs['advisory-checks'];
  const summary = ciPr.jobs['advisory-feedback'];
  const gate = ciPr.jobs['affected-gate'];
  assert.ok(warm && plan && checks && summary, 'advisory lane reuses warm build, then runs exact plan, checks, and summary');
  for (const [id, job] of Object.entries({ 'advisory-test-plan': plan, 'advisory-checks': checks, 'advisory-feedback': summary })) {
    assert.match(job.if ?? '', /pull_request/, `${id} runs only for PRs`);
    assert.ok(!gate.needs.includes(id), `${id} cannot delay or fail the required gate`);
    assert.ok(!ciPr.jobs['ci-evidence'].needs.includes(id), `${id} remains advisory evidence`);
  }
  assert.match(warm.if, /pull_request/);
  assert.ok(!gate.needs.includes('warm-build'), 'the optional producer must not delay the PR gate');
  assert.ok(!ciPr.jobs['ci-evidence'].needs.includes('warm-build'), 'the optional producer must not become required evidence');
  assert.equal(warm.outputs.build_available, '${{ steps.identity.outputs.has_build }}');
  assert.equal(warm.outputs.artifact_name, '${{ steps.identity.outputs.key }}');
  assert.ok(warm.steps.some(step => step.uses?.startsWith('actions/upload-artifact@') && step.with.name === '${{ steps.identity.outputs.key }}'));
  assert.ok(plan.needs.includes('e2e-test-plan'));
  assert.ok(plan.steps.some(step => /affected-test-shards\.mjs plan/.test(step.run ?? '')));
  assert.match(plan.outputs.checks_matrix, /steps\.lanes\.outputs\.checks_matrix/);
  assert.ok(plan.steps.some(step => step.name === 'Plan exact advisory lanes' && /run-affected-advisory\.mjs plan-lanes/.test(step.run ?? '')));
  assert.ok(checks.needs.includes('warm-build') && checks.needs.includes('advisory-test-plan'));
  assert.match(checks.if, /build_available == 'true'/);
  assert.equal(checks.strategy['fail-fast'], false);
  assert.equal(checks.strategy.matrix, '${{ fromJSON(needs.advisory-test-plan.outputs.checks_matrix) }}');
  assert.ok(checks.steps.some(step => step.uses?.startsWith('actions/download-artifact@') && step.with.name === '${{ needs.warm-build.outputs.artifact_name }}'),
    'consumer downloads the exact warm artifact from this workflow run');
  const warmDownload = checks.steps.find(step => step.uses?.startsWith('actions/download-artifact@') && step.with.name === '${{ needs.warm-build.outputs.artifact_name }}');
  assert.equal(warmDownload.uses, 'actions/download-artifact@3e5f45b2cfb9172054b4087a40e8e0b5a5461e7c',
    'warm artifact consumer uses the repository-pinned download action revision');
  const warmNode = checks.steps.find(step => step.name === 'Read exact warm-build Node version');
  const nodeSetup = checks.steps.find(step => step.uses?.startsWith('actions/setup-node@'));
  assert.ok(warmNode && nodeSetup, 'consumer reads the producer Node patch from the downloaded manifest');
  assert.ok(checks.steps.indexOf(warmDownload) < checks.steps.indexOf(warmNode)
    && checks.steps.indexOf(warmNode) < checks.steps.indexOf(nodeSetup),
  'the same-run warm artifact is available before Node is pinned');
  assert.match(warmNode.run, /\.toolchain\.node/);
  assert.match(warmNode.run, /\^v24\\\\\./, 'unsupported or malformed Node versions fail closed');
  assert.equal(nodeSetup.with['node-version'], '${{ steps.warm-node.outputs.version }}',
    'the advisory consumer uses the exact Node version that produced the artifact');
  const warmImport = checks.steps.find(step => /import-warm-build\.mjs/.test(step.run ?? ''));
  assert.ok(warmImport,
    'consumer verifies and safely imports the matching build output');
  const imageFallback = checks.steps.find(step => step.name === 'Clean and rebuild affected packages after runner image drift');
  assert.ok(imageFallback, 'consumer has a cold-build fallback for verified hosted image-version drift');
  assert.equal(warmImport.id, 'warm-import');
  assert.equal(imageFallback.if, "steps.warm-import.outputs.image_version_mismatch == 'true'");
  assert.match(imageFallback.run, /find .* -name dist .* -exec rm -rf/);
  assert.match(imageFallback.run, /run build --affected --diff-only/);
  const advisoryTasks = checks.steps.find(step => /run-affected-advisory\.mjs/.test(step.run ?? ''));
  assert.ok(checks.steps.indexOf(warmImport) < checks.steps.indexOf(imageFallback)
    && checks.steps.indexOf(imageFallback) < checks.steps.indexOf(advisoryTasks),
  'only a verified image-version mismatch rebuilds before the assigned tests');
  assert.equal(checks.steps.filter(step => /run build\b/.test(step.run ?? '')).length, 1,
    'no fallback build runs for other warm artifact mismatches');
  assert.equal(advisoryTasks.env.RUN_TYPE_CHECK, undefined);
  assert.equal(advisoryTasks.env.ADVISORY_LANE, '${{ matrix.lane }}');
  const corepackWarmup = checks.steps.find(step => step.name === 'Prepare pinned Corepack pnpm cache');
  assert.equal(corepackWarmup.run, 'corepack pnpm --version');
  assert.ok(checks.steps.indexOf(corepackWarmup) < checks.steps.indexOf(advisoryTasks),
    'the advisory consumer seeds the same pinned Corepack pnpm cache before tests');
  assert.match(checks.steps.find(step => step.with?.name?.startsWith('advisory-test-results-')).with.name, /matrix\.lane/);
  assert.match(checks.steps.find(step => step.name === 'Upload advisory DevKit logs').with.name, /matrix\.lane/);
  assert.match(summary.if, /^always\(\)/);
  assert.match(summary.steps.find(step => /Summarize advisory/.test(step.name)).run, /NOT RUN/);
  assert.match(summary.steps.find(step => /Summarize advisory/.test(step.name)).run, /warm build/);
  for (const id of ['build', 'checks', 'affected-tests']) {
    assert.match(ciPr.jobs[id].if, /merge_group/);
    assert.ok(gate.needs.includes(id), `${id} remains required for merge groups`);
  }
});

// case: S-262.25
test('ordinary PRs validate QA cases directly and full CI keeps CLI validation', () => {
  const job = ciPr.jobs['affected-cli-qa'];
  const steps = job.steps ?? [];
  const cliValidator = steps.find((step) => step.name === 'Build CLI and validate QA cases');
  const caseValidator = ciPr.jobs['qa-case-validation'].steps.find((step) => step.name === 'Validate QA cases and test claims');
  const packageJson = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

  assert.match(cliValidator.run, /pnpm kb qa cases validate/);
  assert.equal(packageJson.scripts.kb, 'node ./cli/bin/dist/bin.js',
    'full CI keeps validation through the built CLI');
  assert.ok(cliValidator.run.indexOf('pnpm --filter @kb-labs/qa build:cli') < cliValidator.run.indexOf('pnpm kb qa cases validate'));
  assert.ok(cliValidator.run.indexOf('pnpm kb project add') < cliValidator.run.indexOf('pnpm kb qa cases validate'));
  assert.ok(cliValidator.run.includes('pnpm kb workflow lint --path .kb/workflows --strict'));
  assert.match(caseValidator.run, /node scripts\/ci\/qa-case-validation\.mjs/);
  assert.doesNotMatch(caseValidator.run, /pnpm|kb qa|build:cli/);
  assert.equal(installerJourney.jobs['kb-journey-gate'].uses, './.github/workflows/kb-journey-gate.yml',
    'installer journey delegates QA validation and audit to kb-journey-gate.yml');
});

test('every devkit test job uploads its task logs when it fails', () => {
  const testJobs = jobs.filter(([id, job]) => devkitTestRuns(job).length > 0 || id === 'affected-tests');
  assert.equal(testJobs.length, 2);
  for (const [id, job] of testJobs) {
    const upload = (job.steps ?? []).find((s) => String(s.uses ?? '').startsWith('actions/upload-artifact@') && s.if === 'failure()');
    assert.ok(upload, `${id} must upload .kb/devkit/logs with if: failure()`);
    assert.equal(upload.with.path, '.kb/devkit/logs/');
    assert.match(upload.with.name, new RegExp(id));
  }
});

// case: S-262.28
test('affected unit and CLI shards run only for full execution and preserve exact task coverage', () => {
  const plan = ciPr.jobs['affected-test-plan'];
  const shards = ciPr.jobs['affected-tests'];
  assert.equal(plan.if, "github.event_name == 'merge_group' || contains(github.event.pull_request.labels.*.name, 'full-ci')");
  assert.equal(shards.if, plan.if);
  assert.equal(shards.name, 'Tests / Affected unit and CLI shard ${{ matrix.shard }}');
  assert.deepEqual(plan.needs, ['build-tools', 'e2e-test-plan']);
  assert.equal(plan.outputs.effective_base, '${{ needs.e2e-test-plan.outputs.effective_base }}');
  assert.ok(!ciPr.jobs['affected-lint'].needs.includes('affected-test-plan'), 'fast PR lint must not wait for the full test selector');
  assert.deepEqual(shards.needs, ['build-tools', 'build', 'affected-test-plan']);
  assert.equal(shards.strategy['fail-fast'], false);
  assert.equal(shards.strategy.matrix, '${{ fromJSON(needs.affected-test-plan.outputs.test_matrix) }}');
  const corepackWarmup = shards.steps.find((step) => step.name === 'Prepare pinned Corepack pnpm cache');
  assert.equal(corepackWarmup.run, 'corepack pnpm --version', 'affected tests must seed the pinned packageManager in Corepack cache');
  const packageManager = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).packageManager;
  assert.match(packageManager, /^pnpm@\d+\.\d+\.\d+$/, 'the Corepack target must come from the pinned root packageManager');
  assert.ok(shards.steps.indexOf(corepackWarmup) < shards.steps.findIndex((step) => step.run === 'pnpm install --frozen-lockfile'));
  assert.ok(shards.steps.indexOf(corepackWarmup) < shards.steps.findIndex((step) => /affected-test-shards\.mjs run/.test(step.run ?? '')));
  assert.match(plan.outputs.test_matrix, /steps.plan.outputs.test_matrix/);
  const planUpload = plan.steps.find((step) => step.uses?.startsWith('actions/upload-artifact@') && step.with.name === 'affected-test-plan');
  assert.equal(planUpload.with['include-hidden-files'], true, 'affected plan artifact must include its .ci files');
  const packageSelection = plan.steps.find((step) => /Resolve package selection/.test(step.name)).run;
  assert.match(packageSelection, /filter-ci-only-affected-paths\.mjs --json/);
  assert.match(packageSelection, /--changed-files-file \.ci\/affected-selection-paths\.json/);
  assert.match(plan.steps.find((step) => step.uses?.startsWith('actions/upload-artifact@') && step.with.name === 'affected-test-plan').with.path, /affected-selection-paths\.json/);
  assert.ok(!shards.steps.some((step) => /Build CLI and validate QA cases/.test(step.name)), 'CLI build/QA must not serialize test shard 1');
  assert.equal(ciPr.jobs['affected-cli-qa'].if, shards.if);
  assert.deepEqual(ciPr.jobs['affected-cli-qa'].needs, ['build-tools', 'build']);
  assert.match(ciPr.jobs['qa-case-validation'].if, /pull_request/);
  assert.match(ciPr.jobs['qa-case-validation'].if, /qa_cases_changed == 'true'/);
  assert.match(shards.steps.find((step) => /Run affected unit and CLI tests/.test(step.name)).run, /affected-test-shards\.mjs run/);
  assert.match(readFileSync(join(root, 'scripts/ci/affected-test-shards.mjs'), 'utf8'), /'--concurrency', '2'/,
    '16 GB hosted runners can safely run two memory-admitted package tasks per shard');
  const shardResultUpload = shards.steps.find((step) => step.uses?.startsWith('actions/upload-artifact@') && step.if === 'always()' && step.with.name === 'affected-test-shard-result-${{ matrix.shard }}');
  assert.equal(shardResultUpload.with['include-hidden-files'], true, 'shard result artifact must include its .ci file');
  assert.ok(ciPr.jobs['affected-gate'].needs.includes('affected-test-plan'));
  assert.ok(ciPr.jobs['affected-gate'].needs.includes('affected-cli-qa'));
  assert.ok(ciPr.jobs['ci-evidence'].needs.includes('affected-test-plan'));
  assert.ok(ciPr.jobs['ci-evidence'].needs.includes('affected-cli-qa'));
  assert.match(ciPr.jobs['affected-gate'].steps.find((step) => /Verify complete affected test shard coverage/.test(step.name)).run, /affected-test-shards\.mjs verify/);
  assert.match(ciPr.jobs['affected-gate'].steps.find((step) => /Verify tested SHA/.test(step.name)).env.FULL_EXECUTION, /merge_group/);
  const shardPlanner = readFileSync(join(root, 'scripts/ci/affected-test-shards.mjs'), 'utf8');
  assert.match(shardPlanner, /DEFERRED_TEST_PACKAGES/);
  assert.match(shardPlanner, /kb-create/);
  assert.match(shardPlanner, /master CI and nightly full-workspace checks/);
  const master = load(readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8'));
  const masterUnit = master.jobs.checks.steps.find((step) => step.name === 'Run ${{ matrix.task }} (shipped lane)');
  assert.match(masterUnit.run, /run \$\{\{ matrix\.task \}\} --lane shipped --no-cache/,
    'master CI runs the complete shipped kb-create test task');
  assert.ok(devkit.workspace.categories['go-binary'].match.includes('tools/kb-create'));
  assert.equal(devkit.tasks.test.find((task) => task.categories?.includes('go-binary')).command, 'make test',
    'the complete Go suite remains registered for kb-create');
  const nightlyTests = master.jobs.checks.steps.find((step) => step.name === 'Run ${{ matrix.task }} (full nightly scope)');
  assert.match(nightlyTests.run, /run \$\{\{ matrix\.task \}\} --no-cache/,
    'nightly retains every package in the full workspace test task');
  assert.doesNotMatch(nightlyTests.run, /--lane/);
  assert.ok(devkit.tasks.test.some((task) => task.categories?.includes('internal-tool')),
    'the unfiltered task includes internal-tool checks');
  const launcherContracts = ciPr.jobs['launcher-v2-contracts'];
  assert.equal(launcherContracts.needs, 'e2e-test-plan');
  assert.equal(launcherContracts.strategy.matrix.include.length, 5,
    'the fast V2 contract shards remain in the PR gate when launcher sources change');
});

// case: S-262.22
test('master checks its own snapshot and release candidate keeps strict workspace checks', () => {
  const ci = load(readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8'));
  const profile = JSON.parse(readFileSync(join(root, 'scripts/ci/verification-profile.json'), 'utf8'));
  const steps = runs(ci.jobs['devkit-checks']);
  const compare = steps.find((step) => step.run.includes('scripts/ci/devkit-baseline.mjs'));

  assert.equal(compare.if, "github.ref == 'refs/heads/master' || inputs.run-full == true");
  assert.equal(compare.shell, 'bash');
  assert.match(compare.run, /devkit-baseline\.mjs "\$report" "\$CI_SOURCE_SHA"/);
  const sourceProof = steps.find((step) => step.name === 'Verify workspace check source SHA');
  assert.equal(sourceProof.env.EXPECTED_SHA, '${{ env.CI_SOURCE_SHA }}');
  assert.match(sourceProof.run, /\^\[0-9a-fA-F\]\{40\}\$/);
  assert.match(sourceProof.run, /git rev-parse HEAD.*EXPECTED_SHA/s);
  assert.ok(steps.some((step) => step.if === "github.ref != 'refs/heads/master' && inputs.run-full != true" &&
    step.run === './tools/kb-devkit/kb-devkit check'));
  assert.deepEqual(profile.stages['kb-devkit-check'].args, ['check', '--exclude', 'ci-clean-machine-lanes,go-module-suite']);
  assert.deepEqual(profile.stages['go-module-suite'].args, ['check', '--only', 'go-module-suite']);
  assert.ok(profile.buildDependentTestStages.candidate.includes('kb-devkit-check'));
  assert.ok(profile.buildDependentTestStages.candidate.includes('go-module-suite'));
  assert.ok(profile.buildDependentTestStages.candidate.includes('journey-unit-suite'));
  assert.ok(profile.independentTestStages.candidate.includes('ci-script-suite'));
});

// case: S-334.2
test('workspace check workflows fail when generated agent guidance drifts', () => {
  const ciPr = load(readFileSync(join(root, '.github/workflows/ci-pr.yml'), 'utf8'));
  const ci = load(readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8'));
  const nightly = load(readFileSync(join(root, '.github/workflows/reusable-nightly-workspace.yml'), 'utf8'));
  const prJob = ciPr.jobs['agent-guidance-sync'];
  const ciStep = ci.jobs['devkit-checks'].steps.find((step) => step.name === 'Check shared agent guidance drift');
  const nightlyStep = nightly.jobs['full-workspace'].steps.find((step) => step.name === 'Check shared agent guidance drift');
  const prStep = prJob.steps.find((step) => step.name === 'Check shared agent guidance drift');

  assert.deepEqual(prJob.needs, ['build-tools']);
  assert.equal(prStep.run, './tools/kb-devkit/kb-devkit sync --source agent-guidance --check --verbose');
  assert.equal(ciStep.run, './tools/kb-devkit/kb-devkit sync --source agent-guidance --check --verbose');
  assert.equal(nightlyStep.run, prStep.run);
});
