import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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

// case: S-325.1
test('draft-only routing gates build jobs while keeping the PR plan and required Journey workflow', () => {
  const { preflight, 'e2e-test-plan': plan, 'build-tools': tools, 'release-build-preflight': release } = ciPr.jobs;
  assert.equal(preflight.outputs.drafts_only, '${{ steps.route.outputs.drafts_only }}');
  assert.match(preflight.steps.find((step) => step.id === 'route').env.FORCE_CODE_CI, /'full-ci'.*'candidate'/);
  assert.equal(preflight.steps[0].with['fetch-depth'], 2);
  assert.ok(preflight.steps.slice(2).every((step) => step.if === "steps.route.outputs.drafts_only != 'true'"));
  for (const job of [tools, release]) {
    assert.equal(job.needs, 'preflight');
    assert.equal(job.if, "needs.preflight.outputs.drafts_only != 'true'");
  }
  assert.equal(plan.needs, 'preflight');
  assert.ok(plan.steps.some((step) => step.with?.name === 'e2e-test-plan'));
  assert.equal(workflow('journey-pr.yml').jobs['baseline-delta'].name, 'Journey baseline delta');
});

// case: S-325.1
test('draft routing uses the verified merge diff and stays conservative across the boundary', (t) => {
  const route = ciPr.jobs.preflight.steps.find((step) => step.id === 'route');
  assert.ok(route);
  const fixture = mkdtempSync(join(tmpdir(), 'ci-draft-route-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: fixture, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const draft = join(fixture, 'docs/plans/agents/draft.md');
  mkdirSync(dirname(draft), { recursive: true });
  writeFileSync(draft, 'Draft before edit');
  writeFileSync(join(fixture, 'source.ts'), 'export const original = true;');
  git('init', '-b', 'base');
  git('config', 'user.email', 'ci@example.invalid');
  git('config', 'user.name', 'CI fixture');
  git('config', 'commit.gpgsign', 'false');
  git('add', '.');
  git('commit', '-m', 'base');
  const base = git('rev-parse', 'HEAD');

  function classify(change, overrides = {}) {
    git('switch', 'base');
    git('reset', '--hard', base);
    git('clean', '-fd');
    git('switch', '-C', 'proposal');
    change();
    git('add', '-A');
    git('commit', '--allow-empty', '-m', 'proposed change');
    const head = git('rev-parse', 'HEAD');
    git('switch', 'base');
    git('merge', '--no-ff', '--no-edit', head);
    const output = join(fixture, 'output');
    writeFileSync(output, '');
    execFileSync('bash', ['-e', '-o', 'pipefail', '-c', route.run], {
      cwd: fixture,
      env: {
        ...process.env,
        FORCE_CODE_CI: 'false',
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: join(fixture, 'summary'),
        GITHUB_SHA: git('rev-parse', 'HEAD'),
        PR_BASE_SHA: base,
        PR_HEAD_SHA: head,
        RUNNER_TEMP: fixture,
        ...overrides,
      },
    });
    return readFileSync(output, 'utf8').trim();
  }

  const editDraft = () => writeFileSync(draft, 'Draft after edit');
  assert.equal(classify(editDraft), 'drafts_only=true');
  assert.equal(classify(() => writeFileSync(join(dirname(draft), 'new draft.md'), 'New draft')), 'drafts_only=true');
  assert.equal(classify(() => rmSync(draft)), 'drafts_only=true');
  assert.equal(classify(() => renameSync(draft, join(dirname(draft), 'draft renamed.md'))), 'drafts_only=true');
  assert.equal(classify(() => renameSync(draft, join(fixture, 'moved.md'))), 'drafts_only=false');
  assert.equal(classify(() => {
    editDraft();
    writeFileSync(join(fixture, 'source.ts'), 'export const changed = true;');
  }), 'drafts_only=false');
  assert.equal(classify(() => {
    rmSync(draft);
    symlinkSync('../../../source.ts', draft);
  }), 'drafts_only=false');
  assert.equal(classify(() => {}), 'drafts_only=false');
  assert.equal(classify(editDraft, { FORCE_CODE_CI: 'true' }), 'drafts_only=false');
  assert.equal(classify(editDraft, { PR_BASE_SHA: 'unexpected' }), 'drafts_only=false');
});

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

test('full unit and CLI tests gate the shipped lane only', () => {
  const full = ciPr.jobs['full-unit-tests'];
  const steps = devkitTestRuns(full);
  assert.ok(steps.length >= 2, 'full tests still run unit and CLI handler tests');
  for (const step of steps) assert.match(step.run, /--lane shipped\b/, `${step.name} must be limited to the shipped lane`);
});

// case: S-262.7
test('master unit tests use the shipped lane while lint and type-check stay workspace-wide', () => {
  const ci = load(readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8'));
  const steps = ci.jobs.checks.steps;
  const shipped = steps.find((step) => step.name === 'Run ${{ matrix.task }} (shipped lane)');
  const broad = steps.find((step) => step.name === 'Run ${{ matrix.task }} (lint / type-check)');

  assert.equal(shipped.if, "matrix.task == 'test' || matrix.task == 'test:cli'");
  assert.match(shipped.run, /kb-devkit run \$\{\{ matrix\.task \}\} --lane shipped --no-cache/);
  assert.equal(broad.if, "matrix.task == 'lint' || matrix.task == 'type-check'");
  assert.match(broad.run, /kb-devkit run \$\{\{ matrix\.task \}\} --no-cache/);
  assert.doesNotMatch(broad.run, /--lane/);
});

test('full workspace dist is built once and shared by full tests and Devkit checks', () => {
  const producerId = 'full-dist-for-devkit-build';
  const producer = ciPr.jobs[producerId];
  const consumers = [ciPr.jobs['full-unit-tests'], ciPr.jobs['devkit-checks']];

  assert.ok(producer, 'the shared full-dist producer must exist');
  assert.equal(producer.steps.filter((step) => /kb-devkit run build\b/.test(step.run ?? '')).length, 1);
  assert.equal(producer.steps.find((step) => /kb-devkit run build\b/.test(step.run ?? '')).run, './tools/kb-devkit/kb-devkit run build');
  assert.ok(producer.steps.some((step) => step.with?.name === 'full-dist-for-devkit-checks'));
  for (const consumer of consumers) {
    assert.ok(consumer.needs.includes(producerId), 'both consumers must depend on the producer');
    assert.ok(consumer.steps.some((step) => step.with?.name === 'full-dist-for-devkit-checks'));
  }
  assert.ok(!ciPr.jobs['devkit-checks'].needs.includes('full-unit-tests'), 'Devkit checks can run alongside full tests');
  assert.ok(ciPr.jobs['ci-evidence'].needs.includes(producerId));
});

// case: S-262.25
test('PR affected gate is an always-running SHA-bound check independent of shadow jobs', () => {
  const gate = ciPr.jobs['affected-gate'];
  assert.ok(gate, 'the required-check candidate must have a stable job id');
  assert.equal(gate.name, 'PR gate / Affected');
  assert.equal(gate.if, 'always()');
  assert.deepEqual(gate.needs, [
    'preflight', 'affected-release-preflight', 'build', 'checks', 'affected-tests', 'internal-tool-tests', 'e2e-test-plan',
    'affected-e2e-prepare', 'affected-e2e-docker', 'affected-e2e-auth', 'affected-e2e-oauth',
    'launcher-v2-contracts', 'launcher-e2e',
  ]);
  for (const shadow of ['full-unit-tests', 'full-dist-for-devkit-build', 'devkit-checks', 'baseline-delta']) {
    assert.ok(!gate.needs.includes(shadow), `${shadow} stays outside the independent gate`);
  }
  assert.equal(ciPr.env.KB_DEVKIT_BASE_REF,
    '${{ github.event.pull_request.base.sha }}...${{ github.sha }}',
    'affected selection uses immutable base and tested merge SHAs');
  const verify = gate.steps.find((step) => step.name === 'Verify tested SHA and summarize affected scope');
  assert.equal(verify.env.EXPECTED_SHA, '${{ github.sha }}');
  assert.equal(verify.env.EXPECTED_BASE_SHA, '${{ github.event.pull_request.base.sha }}');
  assert.match(verify.run, /affected-pr-gate\.mjs/);
  const gateScript = readFileSync(join(root, 'scripts/ci/affected-pr-gate.mjs'), 'utf8');
  assert.match(gateScript, /SHA mismatch/);
  assert.match(gateScript, /missing/);
  assert.match(gateScript, /skipped/);
  assert.match(gateScript, /rev-parse', 'HEAD'/);
  assert.match(gateScript, /rev-parse', 'HEAD\^1'/);
  assert.equal(workflow('journey-pr.yml').jobs['baseline-delta'].name, 'Journey baseline delta',
    'the existing required Journey check remains active during rollout');
  assert.equal(gate.steps[0].with['fetch-depth'], 2, 'the merge parent must be available to verify the PR base');
  assert.ok(!gate.needs.includes('release-build-preflight'),
    'the gate must not wait for the unconditional shadow preflight');
  const release = ciPr.jobs['affected-release-preflight'];
  assert.equal(release.needs, 'e2e-test-plan');
  assert.equal(release.if, "needs.e2e-test-plan.outputs.release_preflight_required == 'true'");
  assert.equal(release.steps.find((step) => step.uses?.includes('release-build-preflight')).with['commit-sha'], '${{ github.sha }}');
  assert.deepEqual(ciPr.jobs['affected-tests'].needs, ['build-tools', 'build']);
  assert.ok(!ciPr.jobs['affected-tests'].needs.includes('full-dist-for-devkit-build'));
  assert.ok(ciPr.jobs['affected-tests'].steps.some((step) => /qa cases validate/.test(step.run ?? '')));
  const qa = ciPr.jobs['affected-tests'].steps.find((step) => /qa cases validate/.test(step.run));
  assert.match(qa.run, /--packages @kb-labs\/cli-bin/);
  assert.match(qa.run, /pnpm --filter @kb-labs\/qa build:cli/);
  assert.match(qa.run, /export KB_HOME=/);
  assert.doesNotMatch(qa.run, /GITHUB_ENV/, 'the temporary QA project home must not leak into later test processes');
  assert.match(qa.run, /pnpm kb project add/);
  const toolInstall = ciPr.jobs['affected-tests'].steps.find((step) => step.name === 'Install Go tools');
  assert.match(toolInstall.run, /cp tools-bin\/kb-dev tools\/kb-dev\/kb-dev/,
    'shared testing helpers need the kb-dev executable in addition to kb-devkit');
  const adapterConfig = readFileSync(join(root, '.kb/kb.config.jsonc'), 'utf8');
  const adapterSection = adapterConfig.match(/"adapters"\s*:\s*\{([^}]+)\}/s)?.[1];
  assert.ok(adapterSection, 'the workspace platform adapter config must be readable');
  const configuredPackages = [...adapterSection.matchAll(/"[^\"]+"\s*:\s*"(@kb-labs\/[^\"]+)"/g)]
    .map(([, packagePath]) => packagePath.split('/').slice(0, 2).join('/'));
  const cliBuild = qa.run.split('\n')[0];
  for (const packageName of new Set(configuredPackages)) {
    assert.ok(cliBuild.includes(packageName), `${packageName} must be built before project registration`);
  }
  assert.ok(cliBuild.includes('@kb-labs/adapters-openai'),
    'OpenAI provides the manifest-discovered local embeddings default used by the root workspace');
});

// case: S-262.25
test('PR affected E2E runs selected suites in the same workflow run as the gate', () => {
  const plan = ciPr.jobs['e2e-test-plan'];
  assert.ok(plan.outputs?.generic && plan.outputs?.has_auth && plan.outputs?.has_oauth && plan.outputs?.has_launcher && plan.outputs?.release_preflight_required,
    'the validated plan exposes its selected E2E scope');
  for (const id of ['affected-e2e-prepare', 'affected-e2e-docker', 'affected-e2e-auth', 'affected-e2e-oauth']) {
    const job = ciPr.jobs[id];
    assert.ok(job, `${id} must be part of the PR run`);
    assert.ok(!String(job.if ?? '').includes("github.event_name == 'workflow_run'"));
  }
  assert.equal(ciPr.jobs['affected-e2e-prepare'].with['checkout-ref'], '${{ github.sha }}');
  assert.equal(ciPr.jobs['affected-e2e-prepare'].with['cache-mode'], 'off');
  assert.match(ciPr.jobs['affected-e2e-prepare'].if, /has_oauth/);
  assert.equal(ciPr.jobs['affected-e2e-oauth'].if, "needs.e2e-test-plan.outputs.has_auth == 'true' || needs.e2e-test-plan.outputs.has_oauth == 'true'");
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
    const output = join(dir, 'output');
    const script = ciPr.jobs['e2e-test-plan'].steps.find((step) => step.name === 'Create same-run E2E selection').run;
    const run = (selected, changes = []) => {
      writeFileSync(join(dir, '.ci/e2e-test-plan.json'), JSON.stringify({ selected, changes }));
      writeFileSync(output, '');
      return spawnSync('bash', ['-e', '-c', script], { cwd: dir, env: { ...process.env, GITHUB_OUTPUT: output }, encoding: 'utf8' });
    };
    assert.equal(run([]).status, 0);
    assert.match(readFileSync(output, 'utf8'), /generic=\[\]\nhas_auth=false\nhas_oauth=false\nhas_launcher=false\nrelease_preflight_required=false/);
    assert.equal(run([{ runner: 'docker', suites: ['e2e-auth', 'e2e-oauth'] }]).status, 0);
    assert.match(readFileSync(output, 'utf8'), /has_auth=true\nhas_oauth=true/);
    assert.equal(run([{ runner: 'launcher', suites: ['e2e-kb-create'] }]).status, 0);
    assert.match(readFileSync(output, 'utf8'), /has_launcher=true/);
    const launcherGate = ciPr.jobs['launcher-e2e'].steps.find((step) => step.name === 'Apply E2E zone gate');
    const runLauncherGate = (selected, launcherChanged) => {
      writeFileSync(join(dir, '.ci/e2e-test-plan.json'), JSON.stringify({ selected, changes: [] }));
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
      'plugins/release/scripts/candidate-payload.mjs', 'scripts/release-candidate-post-build.sh',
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
    assert.equal(pipeline.jobs['devkit-checks'].name, 'Quality / Workspace checks');
    assert.equal(pipeline.jobs.checks.name, '${{ matrix.label }}');
  }
  assert.equal(workflow('build-go-tools.yml').jobs.build.name, 'Go tools');
  assert.equal(ci.jobs.coverage.name, 'Quality / TypeScript coverage');
  assert.equal(ciPr.jobs['full-unit-tests'].name, 'Tests / Unit and CLI');
  assert.equal(security.jobs['audit-npm'].name, 'Dependency audit');
  assert.deepEqual(ci.jobs.checks.strategy.matrix.include.map(({ task }) => task), ['lint', 'type-check', 'test', 'test:cli']);
  assert.deepEqual(ciPr.jobs.checks.strategy.matrix.include.map(({ task }) => task), ['lint', 'type-check']);

  assert.equal(ci.name, 'CI');
  assert.equal(ciPr.name, 'CI (PR)');
  assert.deepEqual(workflow('e2e-platform.yml').on.workflow_run.workflows, [ci.name, 'Release Binaries']);
  assert.deepEqual(workflow('e2e-affected.yml').on.workflow_run.workflows, [ciPr.name]);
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

// case: S-262.22
test('CI (PR) validates QA cases from the restored CLI dist before repository checks', () => {
  const job = ciPr.jobs['devkit-checks'];
  const steps = job.steps ?? [];
  const find = (name) => steps.findIndex((step) => step.name === name);
  const validatorIndex = find('Validate QA cases and test claims');
  const validator = steps[validatorIndex];
  const packageJson = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const installerSteps = runs(installerJourney.jobs.prepare);
  const installerValidator = installerSteps.find((step) => step.name === 'Validate QA cases and test claims');

  assert.equal(validator.run, 'pnpm kb qa cases validate');
  assert.equal(packageJson.scripts.kb, 'node ./cli/bin/dist/bin.js',
    'the validator uses the built CLI bundled by the dist artifact');
  assert.ok(job.steps.some((step) => step.with?.name === 'full-dist-for-devkit-checks'));
  assert.ok(find('Install dependencies and provision pinned pnpm for clean Go tests') < validatorIndex);
  assert.ok(find('Register checkout for project-scoped CLI checks') < validatorIndex);
  assert.ok(find('Lint workflow definitions') > validatorIndex);
  assert.ok(find('Devkit workspace checks (structure, dependencies, boundaries)') > validatorIndex);
  assert.equal(installerValidator.run, 'pnpm kb qa cases validate',
    'release candidate preparation keeps its existing validation step');
});

test('every devkit test job uploads its task logs when it fails', () => {
  const testJobs = jobs.filter(([, job]) => devkitTestRuns(job).length > 0);
  assert.equal(testJobs.length, 3);
  for (const [id, job] of testJobs) {
    const upload = (job.steps ?? []).find((s) => String(s.uses ?? '').startsWith('actions/upload-artifact@') && s.if === 'failure()');
    assert.ok(upload, `${id} must upload .kb/devkit/logs with if: failure()`);
    assert.equal(upload.with.path, '.kb/devkit/logs/');
    assert.match(upload.with.name, new RegExp(id));
  }
});

// case: S-262.22
test('master checks its own snapshot and release candidate keeps strict workspace checks', () => {
  const ci = load(readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8'));
  const profile = JSON.parse(readFileSync(join(root, 'scripts/ci/verification-profile.json'), 'utf8'));
  const steps = runs(ci.jobs['devkit-checks']);
  const compare = steps.find((step) => step.run.includes('scripts/ci/devkit-baseline.mjs'));

  assert.equal(compare.if, "github.ref == 'refs/heads/master'");
  assert.equal(compare.shell, 'bash');
  assert.match(compare.run, /devkit-baseline\.mjs "\$report" "\$GITHUB_SHA"/);
  assert.ok(steps.some((step) => step.if === "github.ref != 'refs/heads/master'" &&
    step.run === './tools/kb-devkit/kb-devkit check'));
  assert.deepEqual(profile.stages['kb-devkit-check'].args, ['check']);
  assert.ok(profile.buildDependentTestStages.candidate.includes('kb-devkit-check'));
});
