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
test('master CI builds once, runs sharded --no-deps unit tests, and emits source-verification verdict', () => {
  const ci = workflow('ci.yml');
  assert.ok(ci.jobs.build);
  assert.ok(ci.jobs['unit-shards']);
  assert.equal(ci.jobs['unit-shards'].strategy.matrix.shard.length, 4);
  assert.match(
    ci.jobs['unit-shards'].steps.find((s) => s.name === 'Run unit test shard').run,
    /--no-deps --concurrency 2/,
  );
  assert.ok(ci.jobs['go-module-suite']);
  assert.ok(ci.jobs['source-verification']);
  assert.match(
    ci.jobs['source-verification'].steps.find((s) => s.name === 'Emit kb.source-verification/v1 verdict').run,
    /kb\.source-verification\/v1/,
  );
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
  assert.match(buildScript, /go build -trimpath -buildvcs=false/);
  assert.match(buildScript, /main\.version=ci-bootstrap -X main\.commit=none -X main\.date=unknown/);
  assert.ok(workflow('build-go-tools.yml').on.workflow_call.inputs.tools, 'optional tools filter input supported');
});

test('PR CI drops warm-build/advisory duplication and preserves fast-verify, release-tooling-contracts, and evidence checks', () => {
  for (const removed of ['release-build-preflight', 'full-dist-for-devkit-build', 'full-unit-tests', 'devkit-checks', 'warm-build', 'advisory-test-plan', 'advisory-checks', 'advisory-feedback']) {
    assert.equal(ciPr.jobs[removed], undefined, `${removed} must not run in PR CI`);
  }

  for (const retained of ['pr-structure', 'preflight', 'build-tools', 'agent-guidance-sync', 'workspace-standards', 'build', 'pr-fast-verify', 'release-tooling-contracts', 'checks', 'affected-tests', 'affected-cli-qa', 'qa-case-validation', 'internal-tool-tests',
    'affected-lint', 'e2e-test-plan', 'affected-test-plan', 'affected-check-zone-plan', 'launcher-v2-contracts', 'launcher-e2e', 'affected-release-preflight', 'e2e-platform', 'affected-gate', 'ci-evidence']) {
    assert.ok(ciPr.jobs[retained], `${retained} remains part of PR CI`);
  }

  const fastVerify = ciPr.jobs['pr-fast-verify'];
  assert.match(fastVerify.if, /pull_request/);
  assert.match(fastVerify.if, /!github\.event\.pull_request\.draft/);
  assert.match(fastVerify.if, /head\.repo\.full_name == github\.repository/);
  assert.ok(!ciPr.jobs['affected-gate'].needs.includes('pr-fast-verify'), 'advisory fast-verify must not block affected-gate');
  const fastCas = fastVerify.steps.find((s) => s.uses === './.github/actions/devkit-cas');
  assert.equal(fastCas.id, 'devkit-cas');
  assert.equal(fastCas.with.mode, 'read-only');
  assert.equal(fastCas.with['restore-trusted-master'], 'true');
  assert.equal(
    fastVerify.steps.find((s) => s.env?.KB_DEVKIT_REMOTE_CACHE_MODE).env.KB_DEVKIT_REMOTE_CACHE_MODE,
    "${{ steps.devkit-cas.outputs.cache-mode != 'off' && 'ro' || 'off' }}",
  );
  assert.deepEqual(ciPr.jobs.build.permissions, { contents: 'read' });
  assert.ok(ciPr.on.pull_request.types.includes('ready_for_review'));
  assert.equal(ciPr.jobs['affected-e2e-docker'].with['playwright-dir'], "${{ matrix.suite == 'studio' && 'e2e/studio' || '' }}");
});

test('PR preflight runs the targeted CI workflow regression suite including SLO and hygiene guards', () => {
  const preflight = ciPr.jobs.preflight;
  const regression = preflight.steps.find((step) => step.name === 'Run CI workflow and affected-selection regression tests');
  for (const requiredTest of [
    'scripts/ci/ci-pr-lanes.test.mjs',
    'scripts/ci/affected-pr-gate.test.mjs',
    'scripts/ci/remote-verify-workflow.test.mjs',
    'scripts/ci/ci-job-metrics.test.mjs',
    'scripts/ci/ci-clean-machine-lanes-check.test.mjs',
    'scripts/ci/sweep-verify-refs.test.mjs',
  ]) {
    assert.ok(regression.run.includes(requiredTest), `preflight regression suite must run ${requiredTest}`);
  }
  assert.ok(ciPr.jobs['affected-gate'].needs.includes('preflight'), 'the independent gate must require workflow validation');
});

// case: S-325.1
test('docs-only draft route skips workspace setup and pr-fast-verify', () => {
  const preflight = ciPr.jobs.preflight;
  const docsBot = workflow('docs-bot.yml');
  assert.equal(preflight.outputs.docs_only, '${{ steps.draft-route.outputs.docs_only }}');
  const checkout = preflight.steps.find((step) => step.uses?.startsWith('actions/checkout@'));
  assert.equal(checkout.with['fetch-depth'], 0);
  const route = preflight.steps.find((step) => step.id === 'draft-route');
  assert.match(route.run, /scripts\/ci\/draft-pr-route\.mjs/);
  assert.match(route.env.FORCE_CODE_CI, /full-ci/);
  assert.match(route.env.FORCE_CODE_CI, /candidate/);

  const routeTest = preflight.steps.find((step) => step.name === 'Test draft route before workspace setup');
  const pnpmSetup = preflight.steps.find((step) => step.uses?.startsWith('pnpm/action-setup@'));
  const nodeSetup = preflight.steps.find((step) => step.uses?.startsWith('actions/setup-node@'));
  const install = preflight.steps.find((step) => step.run === 'pnpm install --frozen-lockfile');
  const depsLint = preflight.steps.find((step) => step.name === 'Check Single Version Policy (versions + format)');
  const regression = preflight.steps.find((step) => step.name === 'Run CI workflow and affected-selection regression tests');
  assert.ok(routeTest);
  assert.ok(preflight.steps.indexOf(routeTest) < preflight.steps.indexOf(pnpmSetup));
  for (const step of [pnpmSetup, nodeSetup, install, depsLint, regression]) {
    assert.equal(step.if, "steps.draft-route.outputs.docs_only != 'true'", `${step.name ?? step.uses} skips only for the verified docs route`);
  }
  assert.match(ciPr.jobs['pr-fast-verify'].if, /needs\.preflight\.outputs\.docs_only != 'true'/);
  assert.ok(docsBot.on.pull_request, 'Docs Bot remains an independent pull-request workflow');
  assert.ok(ciPr.on.merge_group, 'merge-group runs remain configured');
});

// case: S-262.25
test('PR affected gate is an always-running SHA-bound check with pr-structure, agent-guidance-sync, and e2e-platform wired', () => {
  const gate = ciPr.jobs['affected-gate'];
  assert.ok(gate);
  assert.equal(gate.name, 'PR gate / Affected');
  assert.equal(gate.if, 'always()');
  assert.ok(ciPr.jobs['ci-evidence'].needs.includes('affected-gate'));
  assert.deepEqual(gate.needs, [
    'pr-structure', 'preflight', 'build-tools', 'agent-guidance-sync', 'workspace-standards', 'affected-lint',
    'affected-release-preflight', 'release-tooling-contracts', 'build', 'checks', 'affected-tests', 'affected-cli-qa',
    'qa-case-validation', 'internal-tool-tests', 'e2e-test-plan', 'affected-test-plan', 'affected-check-zone-plan',
    'affected-e2e-prepare', 'affected-e2e-docker', 'affected-e2e-auth', 'affected-e2e-oauth', 'e2e-platform',
    'launcher-v2-contracts', 'launcher-e2e',
  ]);
  const prStructure = ciPr.jobs['pr-structure'];
  assert.equal(prStructure.name, 'Preflight / PR structure');
  assert.deepEqual(prStructure.permissions, { contents: 'read', 'pull-requests': 'read' });
  assert.ok(prStructure.steps.every((step) => step.if === "github.event_name == 'pull_request'"));
  assert.ok(prStructure.steps.some((step) => typeof step.run === 'string' && step.run.includes('validate-pr-description.mjs')));
  assert.ok(!ciPr.on.pull_request.types.includes('edited'));

  const standards = ciPr.jobs['workspace-standards'];
  assert.equal(standards.name, 'Quality / Workspace standards');
  assert.doesNotMatch(JSON.stringify(standards), /KB_DEVKIT_REMOTE_CACHE_/);

  const verify = gate.steps.find((step) => step.name === 'Verify tested SHA and summarize affected scope');
  assert.equal(verify.env.EXPECTED_SHA, '${{ github.sha }}');
  assert.equal(verify.env.PR_STRUCTURE_RESULT, '${{ needs.pr-structure.result }}');
  assert.equal(verify.env.AGENT_GUIDANCE_SYNC_RESULT, '${{ needs.agent-guidance-sync.result }}');
  assert.equal(verify.env.E2E_PLATFORM_RESULT, '${{ needs.e2e-platform.result }}');
  assert.equal(verify.env.EXPECTED_BASE_SHA, '${{ needs.e2e-test-plan.outputs.effective_base }}');
  assert.match(verify.run, /affected-pr-gate\.mjs/);

  const qaJob = ciPr.jobs['qa-case-validation'];
  assert.deepEqual(qaJob.needs, ['e2e-test-plan']);
  assert.match(qaJob.if, /qa_cases_changed == 'true'/);
  const qaStep = qaJob.steps.find((step) => step.name === 'Validate QA cases and test claims');
  assert.match(qaStep.run, /qa-case-validation\.mjs/);
  assert.match(qaStep.run, /set -euo pipefail/);

  // affected-lint must only install Go for the go-tools zone
  const lintGoSteps = ciPr.jobs['affected-lint'].steps.filter((s) => s.uses?.startsWith('actions/setup-go@'));
  assert.equal(lintGoSteps.length, 1, 'affected-lint should install Go only conditionally for go-tools');
  assert.match(String(lintGoSteps[0].if), /matrix\.zone == 'go-tools'/);

  // ci-pr.yml top-level permissions must be contents: read
  assert.deepEqual(ciPr.permissions, { contents: 'read' });
});

test('PR heavy suites stay opt-in except targeted perimeter E2E on non-draft pull_request', () => {
  for (const id of ['affected-release-preflight', 'e2e-platform', 'launcher-e2e']) {
    assert.match(ciPr.jobs[id].if, /full-ci/, `${id} must stay opt-in via full-ci`);
  }
  for (const id of ['affected-e2e-prepare', 'affected-e2e-docker', 'affected-e2e-auth', 'affected-e2e-oauth']) {
    assert.match(ciPr.jobs[id].if, /github\.event_name == 'pull_request'/, `${id} must never run on merge_group`);
    assert.match(ciPr.jobs[id].if, /!github\.event\.pull_request\.draft/, `${id} must skip on draft PRs`);
    assert.match(ciPr.jobs[id].if, /perimeter_/, `${id} auto-runs for critical perimeter PRs`);
    assert.match(ciPr.jobs[id].if, /!contains\(github\.event\.pull_request\.labels\.\*\.name, 'full-ci'\)/,
      `${id} must skip on full-ci where e2e-platform covers all 13 suites`);
  }
  assert.match(ciPr.jobs['affected-e2e-oauth'].if, /perimeter_has_oauth == 'true'/,
    'OAuth auto-runs only when perimeter_has_oauth is true on non-draft PRs without full-ci');

  const e2ePlatform = workflow('e2e-platform.yml');
  const suites = e2ePlatform.jobs.e2e.strategy.matrix.suite;
  assert.ok(suites.includes('mind'));
  assert.ok(suites.includes('rest-api'));
  assert.equal(e2ePlatform.jobs.e2e.with['playwright-dir'], "${{ matrix.suite == 'studio' && 'e2e/studio' || '' }}");
});

// case: S-261.12
test('master push runs lean authoritative CI while nightly runs full workspace and reusable launcher E2E', () => {
  const master = workflow('ci.yml');
  const nightly = workflow('nightly-user-journey.yml');
  assert.equal(master.jobs.deps.if, undefined);
  assert.equal(master.jobs.build.if, undefined);
  assert.equal(master.jobs['unit-shards'].if, undefined);
  assert.equal(master.jobs['devkit-checks'].if, undefined);
  assert.equal(master.jobs['go-module-suite'].if, undefined);
  assert.equal(master.jobs['source-verification'].if, undefined);
  assert.equal(master.on.workflow_call.inputs['checkout-ref'].required, true);
  assert.equal(master.on.workflow_call.inputs['run-full'].required, true);
  assert.equal(master.on.workflow_call.inputs['skip-release-preflight'].default, false);

  const launcher = workflow('reusable-master-launcher-e2e.yml');
  assert.ok(launcher.jobs['prepare-verdaccio'], 'reusable launcher E2E must pack & publish Verdaccio once');
  assert.equal(launcher.jobs['launcher-e2e'].needs, 'prepare-verdaccio');
  assert.deepEqual(launcher.jobs['launcher-e2e'].strategy.matrix.shard, ['core-a', 'core-b', 'journeys', 'lifecycle']);
  assert.match(launcher.jobs['launcher-e2e'].steps.find((step) => step.name === 'Run kb-create e2e via devkit').run,
    /go test -v -race -count=1 -run "\$E2E_RUN" \.\/v2\/e2e\/\.\.\. \.\/v2\/journey\/\.\.\./);

  assert.equal(nightly.jobs['master-ci'].uses, './.github/workflows/ci.yml');
  assert.equal(nightly.jobs['master-ci'].with['run-full'], true);
  assert.equal(nightly.jobs['master-ci'].with['skip-release-preflight'], "${{ needs.schedule-gate.outputs.journey_mode == 'live' }}");
  assert.equal(nightly.on.push, undefined);
});

// case: S-261.12
test('verification-branch nightly creates evidence without writing GitHub issues', () => {
  const nightly = workflow('nightly-user-journey.yml');
  const scorecard = nightly.jobs.report.steps.find((step) => step.name === 'Generate kb-journey audit and Release Readiness Scorecard');
  assert.ok(scorecard);
  assert.doesNotMatch(scorecard.run, /sync_issues|GITHUB_TOKEN/);
  assert.deepEqual(nightly.permissions, { contents: 'read', actions: 'write' });
});

test('internal tools run in their own visible job on their own affected inputs', () => {
  const lane = jobs.filter(([, job]) => devkitTestRuns(job).some((step) => step.run.includes(`--lane ${internalLane[0]}`)));
  assert.equal(lane.length, 1, 'exactly one job runs the internal-tool lane');
  const [id, job] = lane[0];
  assert.equal(job.name, 'Tests / Internal Go tools');
  assert.match(devkitTestRuns(job)[0].run, /--affected --diff-only/);
  assert.ok((job.steps ?? []).some((s) => String(s.uses ?? '').startsWith('actions/setup-go@')));
  assert.ok(ciPr.jobs['ci-evidence'].needs.includes(id));
});

// case: S-262.25
test('ordinary PRs validate QA cases directly and full CI keeps CLI validation', () => {
  const cliValidator = ciPr.jobs['affected-cli-qa'].steps.find((step) => step.name === 'Build CLI and validate QA cases');
  const caseValidator = ciPr.jobs['qa-case-validation'].steps.find((step) => step.name === 'Validate QA cases and test claims');
  assert.match(cliValidator.run, /pnpm kb qa cases validate/);
  assert.ok(cliValidator.run.includes('pnpm kb workflow lint --path .kb/workflows --strict'));
  assert.match(caseValidator.run, /node scripts\/ci\/qa-case-validation\.mjs/);
  assert.equal(installerJourney.jobs['kb-journey-gate'].uses, './.github/workflows/kb-journey-gate.yml');
});

test('every devkit test job uploads its task logs when it fails', () => {
  const testJobs = jobs.filter(([id, job]) => (devkitTestRuns(job).length > 0 || id === 'affected-tests') && id !== 'pr-fast-verify');
  assert.equal(testJobs.length, 2);
  for (const [id, job] of testJobs) {
    const upload = (job.steps ?? []).find((s) => String(s.uses ?? '').startsWith('actions/upload-artifact@') && s.if === 'failure()');
    assert.ok(upload, `${id} must upload .kb/devkit/logs with if: failure()`);
    assert.equal(upload.with.path, '.kb/devkit/logs/');
    assert.match(upload.with.name, new RegExp(id));
  }
});

// case: S-262.22
test('master checks its own snapshot and release candidate keeps strict workspace checks', () => {
  const ci = workflow('ci.yml');
  const profile = JSON.parse(readFileSync(join(root, 'scripts/ci/verification-profile.json'), 'utf8'));
  const steps = runs(ci.jobs['devkit-checks']);
  const compare = steps.find((step) => step.run.includes('scripts/ci/devkit-baseline.mjs'));
  assert.match(compare.run, /devkit-baseline\.mjs "\$report" "\$SOURCE_SHA"/);
  assert.ok(steps.some((step) => step.run === './tools/kb-devkit/kb-devkit check --exclude go-module-suite'));
  assert.deepEqual(profile.stages['kb-devkit-check'].args, ['check', '--exclude', 'ci-clean-machine-lanes,go-module-suite']);
  assert.deepEqual(profile.stages['go-module-suite'].args, ['check', '--only', 'go-module-suite']);
});

// case: S-334.2
test('workspace check workflows fail when generated agent guidance drifts', () => {
  const ci = workflow('ci.yml');
  const prJob = ciPr.jobs['agent-guidance-sync'];
  const ciStep = ci.jobs['devkit-checks'].steps.find((step) => step.name === 'Check shared agent guidance drift');
  const prStep = prJob.steps.find((step) => step.name === 'Check shared agent guidance drift');
  assert.deepEqual(prJob.needs, ['build-tools']);
  assert.equal(prStep.run, './tools/kb-devkit/kb-devkit sync --source agent-guidance --check --verbose');
  assert.equal(ciStep.run, './tools/kb-devkit/kb-devkit sync --source agent-guidance --check --verbose');
});

test('PR build job runs post-build manifest-command-naming for affected plugin-entry packages', () => {
  const steps = ciPr.jobs.build.steps;
  const buildIdx = steps.findIndex((step) => step.name === 'Build (affected dependency closure)');
  const namingIdx = steps.findIndex((step) => step.name === 'Verify affected plugin command naming');
  const packIdx = steps.findIndex((step) => step.name === 'Pack dist artifacts');
  assert.ok(buildIdx >= 0 && namingIdx > buildIdx && packIdx > namingIdx, 'manifest-command-naming must run after affected build and before packing dist');
  const step = steps[namingIdx];
  assert.match(step.run, /filter-ci-only-affected-paths\.mjs/);
  assert.match(step.run, /kb-devkit.*affected.*--json/);
  assert.match(step.run, /plugin-entry/);
  assert.match(step.run, /KB_CHECK_REQUIRED_MANIFEST_PACKAGES="\$REQUIRED_PLUGINS" \.\/tools\/kb-devkit\/kb-devkit check --only manifest-command-naming --json/);
});
