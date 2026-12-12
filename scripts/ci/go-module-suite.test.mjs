import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { load } from 'js-yaml';
import { nativeInstallCommands } from '../../e2e/journey/native-macos-install.mjs';
import { discoverModules } from './go-module-suite.mjs';
import { resolveCorepackHome } from './resolve-corepack-home.mjs';
import { runExternalCheck } from '../checks/lib/run-external-check.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const temporaryDirectories = [];

test.after(() => {
  for (const directory of temporaryDirectories) rmSync(directory, { recursive: true, force: true });
});
const suite = path.join(root, 'scripts/ci/go-module-suite.mjs');

test('coverage instruments only packages consumed by the coverage report while Go tests remain in the regular test task', () => {
  const devkit = load(readFileSync(path.join(root, 'devkit.yaml'), 'utf8'));
  const coverageTasks = devkit.tasks['test:coverage'];
  const goCoverageTasks = devkit.tasks['test:coverage:go'];
  const regularTasks = devkit.tasks.test;

  assert.ok(coverageTasks.length > 0);
  assert.ok(coverageTasks.every((task) => !task.categories.some((category) => ['go-binary', 'internal-tool'].includes(category))),
    'the report aggregator reads Istanbul coverage-final.json, not Go coverage.out');
  assert.ok(goCoverageTasks.some((task) => task.categories.some((category) => ['go-binary', 'internal-tool'].includes(category)) && task.command.includes('-coverprofile=coverage.out')),
    'manual Go coverage remains available as a separate task');
  assert.ok(regularTasks.some((task) => task.categories.some((category) => ['go-binary', 'internal-tool'].includes(category)) && task.command === 'make test'),
    'ordinary Go tests remain part of the regular test task');
});

test('coverage hydrates and verifies the workspace-pinned Corepack package manager before DevKit tests', () => {
  const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));

  assert.match(manifest.packageManager, /^pnpm@\d+\.\d+\.\d+$/);
  for (const scriptName of ['coverage', 'coverage:json']) {
    const script = manifest.scripts[scriptName];
    assert.match(script, /^COREPACK_HOME="\$\(node scripts\/ci\/resolve-corepack-home\.mjs\)" && test -n "\$COREPACK_HOME" && export COREPACK_HOME && corepack install 1>&2 && export COREPACK_ENABLE_NETWORK=0 && corepack pnpm --version >\/dev\/null && /);
    assert.match(script, /kb-devkit run test:coverage/);
  }
});

test('coverage preparation stops on resolver failure and keeps setup output off stdout', () => {
  const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  const shell = (scriptName) => manifest.scripts[scriptName].split(' && ./tools/kb-devkit/')[0];
  const fakeBin = temporaryDirectory('coverage-corepack-shell-');
  const fakeNode = path.join(fakeBin, 'node');
  const fakeCorepack = path.join(fakeBin, 'corepack');
  const marker = path.join(fakeBin, 'corepack-was-called');

  writeFileSync(fakeNode, '#!/bin/sh\nexit 29\n', { mode: 0o700 });
  writeFileSync(fakeCorepack, `#!/bin/sh\nprintf called > '${marker}'\nexit 0\n`, { mode: 0o700 });
  const failing = spawnSync('sh', ['-c', shell('coverage')], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
  });
  assert.equal(failing.status, 29, failing.stderr || failing.stdout);
  assert.equal(failing.stdout, '');
  assert.equal(existsSync(marker), false, 'Corepack must not run after resolver failure');

  writeFileSync(fakeNode, '#!/bin/sh\nprintf \'/tmp/coverage-corepack-cache\'\n', { mode: 0o700 });
  writeFileSync(fakeCorepack, '#!/bin/sh\nif [ "$1" = install ]; then printf install-output; else printf version-output; fi\n', { mode: 0o700 });
  for (const scriptName of ['coverage', 'coverage:json']) {
    const prepared = spawnSync('sh', ['-c', shell(scriptName)], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
    });
    assert.equal(prepared.status, 0, prepared.stderr || prepared.stdout);
    assert.equal(prepared.stdout, '', `${scriptName} must not write setup or version output to stdout`);
    assert.match(prepared.stderr, /install-output/, `${scriptName} directs Corepack install output to stderr`);
  }
});

test('coverage resolves a relative Corepack home once before DevKit changes package cwd', () => {
  const workspace = temporaryDirectory('coverage-corepack-cwd-');
  const canonicalWorkspace = realpathSync(workspace);
  const packageRoot = path.join(canonicalWorkspace, 'tools', 'kb-create');
  mkdirSync(packageRoot, { recursive: true });
  const relativeHome = path.join('cache', 'corepack');
  const xdgCacheHome = path.join(workspace, 'xdg-decoy');
  const resolveFrom = (cwd, corepackHome) => {
    const result = spawnSync(process.execPath, [path.join(root, 'scripts/ci/resolve-corepack-home.mjs')], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, COREPACK_HOME: corepackHome, XDG_CACHE_HOME: xdgCacheHome },
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return result.stdout;
  };

  const workspaceHome = resolveFrom(workspace, relativeHome);
  const taskHome = resolveFrom(packageRoot, workspaceHome);
  const unresolvedTaskHome = resolveFrom(packageRoot, relativeHome);
  assert.ok(path.isAbsolute(workspaceHome));
  assert.equal(workspaceHome, path.resolve(canonicalWorkspace, relativeHome));
  assert.equal(taskHome, workspaceHome, 'exported absolute COREPACK_HOME is stable from a package cwd');
  assert.notEqual(unresolvedTaskHome, workspaceHome, 'the original relative override would resolve differently in a package cwd');
});

function temporaryDirectory(prefix) {
  const directory = mkdtempSync(path.join(os.tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

// case: S-261.1, S-261.9
test('registry-driven suite runs discovered packages with clean HOME and TMPDIR variants', () => {
  const fixture = mkdtempSync(path.join('/tmp', 'go-module-suite-'));
  temporaryDirectories.push(fixture);
  const modulesRoot = path.join(fixture, 'modules');
  const moduleOne = path.join(modulesRoot, 'first');
  const moduleTwo = path.join(modulesRoot, 'second');
  mkdirSync(path.join(moduleOne, 'e2e'), { recursive: true });
  mkdirSync(moduleTwo, { recursive: true });
  writeFileSync(path.join(moduleOne, 'go.mod'), 'module fixture/first\n\ngo 1.22\n');
  writeFileSync(path.join(moduleTwo, 'go.mod'), 'module fixture/second\n\ngo 1.22\n');
  const registry = path.join(fixture, 'devkit.yaml');
  writeFileSync(registry, `workspace:\n  categories:\n    go-binary:\n      language: go\n      match:\n        - "modules/first"\n    internal-tool:\n      language: go\n      match:\n        - "modules/second"\n`);
  const invocations = path.join(fixture, 'go-invocations.jsonl');
  const fakeGo = path.join(fixture, 'go');
  writeFileSync(fakeGo, `#!/bin/sh\nprintf '%s\\n' "{\\"args\\":\\"$*\\",\\"cwd\\":\\"$PWD\\",\\"goos\\":\\"$GOOS\\",\\"home\\":\\"$HOME\\",\\"tmpdir\\":\\"$TMPDIR\\",\\"platform_root\\":\\"$KB_PLATFORM_ROOT\\",\\"kb_home\\":\\"$KB_HOME\\",\\"net_offset\\":\\"$KB_NET_OFFSET\\",\\"goflags\\":\\"$GOFLAGS\\",\\"deadline_scale\\":\\"$KB_TEST_DEADLINE_SCALE\\"}" >> "$GO_SUITE_LOG"\nif [ "$1" = list ]; then printf '%s\\n' 'fixture/first' 'fixture/first/e2e' 'fixture/second'; fi\n`);
  const chmod = spawnSync('chmod', ['+x', fakeGo]);
  assert.equal(chmod.status, 0);

  const result = spawnSync(process.execPath, [suite, '--registry', registry, '--root', fixture, '--go', fakeGo], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      TMPDIR: fixture,
      GO_SUITE_LOG: invocations,
      KB_PLATFORM_ROOT: '/must/be/unset',
      KB_HOME: '/must/be/unset',
      KB_NET_OFFSET: '99',
      GOFLAGS: '-tags=contaminated',
      KB_TEST_DEADLINE_SCALE: '1.5',
    },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const calls = readFileSync(invocations, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const tests = calls.filter((call) => call.args.startsWith('test '));
  const linuxVets = calls.filter((call) => call.args.startsWith('vet '));
  assert.equal(linuxVets.length, 2, 'each discovered module gets one Linux test-file vet pass');
  assert.ok(linuxVets.every((call) => call.goos === 'linux'));
  assert.ok(linuxVets.every((call) => !call.args.includes('/e2e')));
  assert.equal(tests.length, 4, 'two discovered modules run in each of two TMPDIR variants');
  assert.ok(calls.some((call) => call.args.includes('fixture/first/e2e')) === false, 'e2e packages are excluded');
  assert.equal(new Set(tests.map((call) => call.tmpdir)).size, 4, 'every module run has a fresh TMPDIR root');
  assert.deepEqual(tests.map((call) => path.dirname(call.tmpdir)), ['/tmp', '/tmp', fixture, fixture]);
  assert.notEqual(tests[0].tmpdir, tests[1].tmpdir, 'module runs in variant one do not share temp state');
  assert.notEqual(tests[2].tmpdir, tests[3].tmpdir, 'module runs in variant two do not share temp state');
  for (const call of calls) {
    assert.ok(call.home.startsWith(call.tmpdir));
    assert.equal(call.platform_root, '');
    assert.equal(call.kb_home, '');
    assert.equal(call.net_offset, '');
    assert.equal(call.goflags, '');
    assert.equal(call.deadline_scale, '1.5');
  }
  for (const call of tests) {
    assert.ok(call.args.includes('fixture/first') || call.args.includes('fixture/second'));
    assert.ok(!call.args.includes('./...'), 'go test receives the discovered package set');
  }
  assert.match(result.stdout, /modules\/first.*PASS/s);
  assert.match(result.stdout, /modules\/second.*PASS/s);
});

// case: S-261.1
test('suite refuses a TMPDIR root without Unix socket path capacity before running packages', () => {
  const fixture = temporaryDirectory('go-module-suite-long-tmp-');
  const longDefaultTemp = path.join(fixture, 'x'.repeat(180));
  mkdirSync(longDefaultTemp);
  const modulesRoot = path.join(fixture, 'modules');
  const moduleDir = path.join(modulesRoot, 'first');
  mkdirSync(moduleDir, { recursive: true });
  writeFileSync(path.join(moduleDir, 'go.mod'), 'module fixture/first\n\ngo 1.22\n');
  const registry = path.join(fixture, 'devkit.yaml');
  writeFileSync(registry, `workspace:\n  categories:\n    go-binary:\n      language: go\n      match:\n        - "modules/*"\n`);
  const invocations = path.join(fixture, 'go-invocations.jsonl');
  const fakeGo = path.join(fixture, 'go');
  writeFileSync(fakeGo, `#!/bin/sh\nprintf '%s\\n' "$*" >> "$GO_SUITE_LOG"\nif [ "$1" = list ]; then printf '%s\\n' 'fixture/first'; fi\n`);
  const chmod = spawnSync('chmod', ['+x', fakeGo]);
  assert.equal(chmod.status, 0);

  const result = spawnSync(process.execPath, [suite, '--registry', registry, '--root', fixture, '--go', fakeGo], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, TMPDIR: longDefaultTemp, GO_SUITE_LOG: invocations },
  });
  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.match(result.stderr, /GO_SUITE_TMPDIR_SOCKET_PATH_TOO_LONG/);
  assert.match(result.stderr, /variant two/);
  assert.equal(
    result.stderr.trim().split('. Rerun with: ').at(-1),
    `TMPDIR='/tmp' '${process.execPath}' '${suite}' '--registry' '${registry}' '--root' '${fixture}' '--go' '${fakeGo}'`,
  );
  assert.equal(existsSync(invocations), false, 'preflight refusal happens before go list or go test');

  const gate = path.join(root, 'scripts/ci/go-module-suite-gate.mjs');
  const registeredCheck = runExternalCheck(gate, [], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, TMPDIR: longDefaultTemp, GO_SUITE_LOG: invocations, KB_DEVKIT_CHECK_NAME: 'go-module-suite' },
  });
  assert.equal(registeredCheck.exitCode, 1, registeredCheck.stderr || registeredCheck.stdout);
  const issue = registeredCheck.result.issues[0];
  assert.equal(issue.fix, 'Rerun with: kb-devkit check --only go-module-suite');
  assert.ok(issue.message.endsWith("Rerun with: TMPDIR='/tmp' kb-devkit check --only go-module-suite"));
  assert.equal(existsSync(invocations), false, 'registered preflight refusal happens before go list or go test');
});

// case: S-261.1
test('registry discovery fails when it is empty or a registered pattern has no modules', () => {
  const fixture = temporaryDirectory('go-module-suite-empty-');
  const modules = path.join(fixture, 'modules');
  mkdirSync(modules, { recursive: true });
  const registry = path.join(fixture, 'devkit.yaml');
  writeFileSync(registry, 'workspace:\n  categories:\n    go-binary:\n      language: go\n      match: []\n');
  const empty = spawnSync(process.execPath, [suite, '--registry', registry, '--root', fixture], { cwd: root, encoding: 'utf8' });
  assert.notEqual(empty.status, 0);
  assert.match(empty.stderr, /match array|empty set/);

  writeFileSync(registry, 'workspace:\n  categories:\n    go-binary:\n      language: go\n      match:\n        - "modules/*"\n');
  const unmatched = spawnSync(process.execPath, [suite, '--registry', registry, '--root', fixture], { cwd: root, encoding: 'utf8' });
  assert.notEqual(unmatched.status, 0);
  assert.match(unmatched.stderr, /matched no modules/);
});

// case: S-277.1
test('candidate Go module suite excludes internal-tool modules from the devkit category declaration', () => {
  const devkit = load(readFileSync(path.join(root, 'devkit.yaml'), 'utf8'));
  assert.equal(devkit.workspace.categories['internal-tool'].releaseLane, 'internal-tool');
  const modules = discoverModules(root, path.join(root, 'devkit.yaml'));
  assert.ok(!modules.includes('tools/kb-runner'));
  assert.ok(modules.includes('tools/kb-create'));
  assert.ok(modules.includes('tools/clikit'));
});

// case: S-277.1
test('candidate Go suite never invokes a failing internal-tool Go test', () => {
  const fixture = temporaryDirectory('go-suite-release-lane-');
  const gatingModule = path.join(fixture, 'modules/gating');
  const internalModule = path.join(fixture, 'modules/internal');
  mkdirSync(gatingModule, { recursive: true });
  mkdirSync(internalModule, { recursive: true });
  writeFileSync(path.join(gatingModule, 'go.mod'), 'module fixture/gating\n\ngo 1.22\n');
  writeFileSync(path.join(internalModule, 'go.mod'), 'module fixture/internal\n\ngo 1.22\n');
  const registry = path.join(fixture, 'devkit.yaml');
  writeFileSync(registry, [
    'workspace:',
    '  categories:',
    '    shipped-go:',
    '      language: go',
    '      match: [modules/gating]',
    '    private-go:',
    '      language: go',
    '      match: [modules/internal]',
    '      releaseLane: internal-tool',
    '',
  ].join('\n'));
  const calls = path.join(fixture, 'go-calls.log');
  const fakeGo = path.join(fixture, 'go');
  writeFileSync(fakeGo, [
    '#!/bin/sh',
    'printf "%s %s\\n" "$PWD" "$*" >> "$GO_SUITE_LOG"',
    'if [ "$1" = list ]; then printf "%s\\n" fixture/gating; exit 0; fi',
    'if [ "$PWD" = "$GO_SUITE_INTERNAL_DIR" ] && [ "$1" = test ]; then echo runner test failed; exit 1; fi',
    'exit 0',
    '',
  ].join('\n'));
  const chmod = spawnSync('chmod', ['+x', fakeGo]);
  assert.equal(chmod.status, 0);

  const result = spawnSync(process.execPath, [suite, '--registry', registry, '--root', fixture, '--go', fakeGo], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      GO_SUITE_LOG: calls,
      GO_SUITE_INTERNAL_DIR: internalModule,
      GOMODCACHE: path.join(fixture, 'module-cache'),
      GOCACHE: path.join(fixture, 'build-cache'),
    },
  });

  assert.equal(result.status, 0, result.stderr || result.stdout);
  const invocations = readFileSync(calls, 'utf8');
  assert.match(invocations, /modules\/gating/);
  assert.doesNotMatch(invocations, /modules\/internal/);
});

// case: S-261.1
test('local Go suite workspace check derives modules from the devkit go-binary registry', () => {
  const devkit = load(readFileSync(path.join(root, 'devkit.yaml'), 'utf8'));
  const check = devkit.custom_checks.find((item) => item.name === 'go-module-suite');
  assert.equal(check.scope, 'workspace');
  assert.equal(check.categories, undefined);
  assert.equal(check.on.includes('check'), true);
  assert.match(check.run, /scripts\/ci\/go-module-suite-gate\.mjs/);
  assert.match(readFileSync(path.join(root, 'scripts/ci/go-module-suite-gate.mjs'), 'utf8'), /go-module-suite\.mjs/);
  assert.equal(existsSync(path.join(root, '.github/workflows/go-module-tests.yml')), false);
});

// case: S-261.12
test('nightly report writes GitHub issues only for production master runs', () => {
  const workflow = load(readFileSync(path.join(root, '.github/workflows/nightly-user-journey.yml'), 'utf8'));
  assert.equal(workflow.permissions.issues, 'write');
  const report = workflow.jobs.report;
  assert.equal(report.permissions.issues, 'write');
  const aggregate = report.steps.find((step) => step.name === 'Aggregate nightly report');
  assert.ok(aggregate, 'verification branches still generate reports');
  assert.doesNotMatch(aggregate.run, /sync_issues|GITHUB_TOKEN/);
  const syncStep = report.steps.find((step) => step.name === 'Sync nightly issues on production master');
  assert.equal(syncStep.if, "github.ref == 'refs/heads/master' && (github.event_name == 'schedule' || github.event_name == 'workflow_dispatch')");
  assert.match(syncStep.run, /sync_issues/);
  assert.ok(syncStep.env.GITHUB_TOKEN);
  assert.equal(syncStep.env.NIGHTLY_STATUS_ISSUE, '0');
  assert.ok(report.steps.some((step) => step.name === 'Add detailed report to job summary'));
  assert.ok(report.steps.some((step) => step.uses?.startsWith('actions/upload-artifact@')
    && step.with?.name === 'nightly-user-journey-${{ github.run_id }}'));
});

// case: S-284.22
test('reusable installer journey checks out the exact candidate SHA in every job', () => {
  const reusable = load(readFileSync(path.join(root, '.github/workflows/reusable-installer-journey.yml'), 'utf8'));
  const expectedRef = '${{ inputs.ref || github.sha }}';
  const checkoutFor = (jobName) => reusable.jobs[jobName].steps
    .find((step) => step.uses?.startsWith('actions/checkout@'));
  for (const jobName of ['prepare', 'journey', 'native_macos', 'coverage']) {
    assert.ok(checkoutFor(jobName), `${jobName} checks out source`);
    assert.equal(checkoutFor(jobName).with?.ref, expectedRef,
      `${jobName} uses the candidate ref when supplied and the caller workflow SHA otherwise`);
  }

  const releaseCaller = load(readFileSync(path.join(root, '.github/workflows/release-build-candidate.yml'), 'utf8'));
  assert.equal(releaseCaller.jobs['journey-gate'].with.ref, '${{ inputs.commit_sha }}');
  const ordinaryCallers = [
    '.github/workflows/installer-journey.yml',
  ].map((file) => load(readFileSync(path.join(root, file), 'utf8')));
  for (const caller of ordinaryCallers) {
    const job = Object.values(caller.jobs).find((candidate) => candidate.uses === './.github/workflows/reusable-installer-journey.yml');
    assert.ok(job, 'ordinary caller invokes the reusable installer journey');
    assert.equal(job.with?.ref, undefined, 'ordinary callers retain the workflow run SHA default');
  }
  const nightly = load(readFileSync(path.join(root, '.github/workflows/nightly-user-journey.yml'), 'utf8'));
  const nightlyJob = Object.values(nightly.jobs).find((candidate) => candidate.uses === './.github/workflows/reusable-installer-journey.yml');
  assert.ok(nightlyJob, 'nightly caller invokes the reusable installer journey');
  assert.equal(nightlyJob.with?.ref, '${{ github.sha }}', 'nightly caller pins installer verification to its triggering SHA');
});

// case: S-261.2
test('reusable installer workflow runs a native macOS install from the candidate artifact', () => {
  const workflow = load(readFileSync(path.join(root, '.github/workflows/reusable-installer-journey.yml'), 'utf8'));
  assert.deepEqual(workflow.jobs.journey.strategy.matrix.os, ['ubuntu-latest']);
  const native = workflow.jobs.native_macos;
  assert.equal(native['runs-on'], 'macos-latest');
  const nodeSetup = native.steps.find((step) => step.uses?.startsWith('actions/setup-node@'));
  assert.equal(nodeSetup.with['node-version-file'], 'package.json');
  const coverage = workflow.jobs.coverage;
  const coverageNodeSetup = coverage.steps.find((step) => step.uses?.startsWith('actions/setup-node@'));
  assert.equal(coverageNodeSetup.with['node-version-file'], 'package.json');
  const downloads = native.steps.find((step) => step.uses?.startsWith('actions/download-artifact@'));
  assert.equal(downloads.with.name, 'installer-journey-candidate');
  const nativeBuild = native.steps.find((step) => step.name === 'Build native Journey runner inputs');
  assert.match(nativeBuild.run, /mktemp \"\$GITHUB_WORKSPACE\/\.devkit-native\.XXXXXX\.yaml\"/);
  assert.match(nativeBuild.run, /trap .*rm -f \"\$NATIVE_DEVKIT_CONFIG\"/);
  assert.match(nativeBuild.run, /extends:\n\s+- \$GITHUB_WORKSPACE\/devkit\.yaml/);
  assert.match(nativeBuild.run, /task_memory_mb: 4096/);
  assert.match(nativeBuild.run, /run build --affected --concurrency 1/);
  assert.equal(nativeBuild.env.NODE_OPTIONS, '--max-old-space-size=4096',
    'native build worker heaps are raised to match the explicit DevKit task memory budget');
  const failureLogs = native.steps.find((step) => step.name === 'Upload DevKit task logs on failure');
  assert.equal(failureLogs.if, 'failure()');
  assert.match(failureLogs.with.path, /\.kb\/devkit\/logs\/\*\.log/);
  assert.equal(failureLogs.with['include-hidden-files'], true);
  const playwrightInstall = native.steps.find((step) => step.name === 'Install isolated Playwright browser');
  assert.equal(playwrightInstall.run, 'corepack pnpm --dir e2e/studio exec playwright install chromium',
    'Playwright runs from the workspace package that owns the dependency');
  const nativeRunner = readFileSync(path.join(root, 'e2e/journey/native-run.sh'), 'utf8');
  assert.match(nativeRunner, /e2e\/studio\/node_modules\/\.bin\/playwright/);
  assert.match(nativeRunner, /e2e\/studio\/journey-playwright\.config\.mjs/);
  const runnerDockerfile = readFileSync(path.join(root, 'e2e/journey/Dockerfile.runner'), 'utf8');
  assert.match(runnerDockerfile, /COPY e2e\/studio\/journey-playwright\.config\.mjs/);
  const setup = native.steps.find((step) => step.name === 'Run the registered release Journey natively');
  assert.equal(setup.run, 'e2e/journey/native-run.sh');
  assert.doesNotThrow(() => accessSync(path.join(root, setup.run), constants.X_OK));
  const upload = native.steps.find((step) => step.uses?.startsWith('actions/upload-artifact@'));
  assert.equal(upload.with?.name, 'service-journey-results-local-macos-native');
  assert.ok(upload.with?.path.includes('.journey/reports/*-native-macos-*.json'));
  assert.match(upload.with?.path, /\.journey\/reports\/invocations\/native-macos\/\*\*/);
  assert.ok(coverage.needs.includes('native_macos'), 'release coverage includes the native Marketplace run');
  assert.ok(!native.steps.some((step) => step.uses?.startsWith('docker/')));
  assert.equal(native['timeout-minutes'] > 0, true);
});

test('installer matrix restores and verifies producer-built workspace outputs before no-build runs', () => {
  const workflow = load(readFileSync(path.join(root, '.github/workflows/reusable-installer-journey.yml'), 'utf8'));
  const prepareUpload = workflow.jobs.prepare.steps.find((step) => step.uses?.startsWith('actions/upload-artifact@'));
  const archive = workflow.jobs.prepare.steps.find((step) => step.name === 'Archive workspace package build outputs');
  const journey = workflow.jobs.journey.steps;
  const download = journey.find((step) => step.uses?.startsWith('actions/download-artifact@'));
  const verify = journey.find((step) => step.name === 'Verify and restore workspace build inputs');
  const identity = journey.find((step) => step.name === 'Verify the builder candidate artifact identity');
  const run = journey.find((step) => step.name === 'Run journey in a fresh container');

  assert.match(archive.run, /mkdir -p \.journey/);
  assert.match(archive.run, /pnpm -r list --depth -1 --parseable/);
  assert.match(archive.run, /workspace_dist_archive\.py/);
  assert.match(prepareUpload.with.path, /\.journey\/workspace-dist\.tar/,
    'the candidate artifact carries inventoried workspace package outputs');
  assert.doesNotMatch(prepareUpload.with.path, /\*\*\/dist\/\*/,
    'the candidate artifact does not upload unrelated dist directories');
  assert.equal(download.with.name, 'installer-journey-candidate');
  assert.match(verify.run, /tar -xf \.journey\/workspace-dist\.tar/);
  assert.match(verify.run, /python3 e2e\/journey\/verify_workspace_checkout\.py/);
  assert.ok(journey.indexOf(download) < journey.indexOf(verify));
  assert.ok(journey.indexOf(identity) < journey.indexOf(verify), 'provenance authenticates the archive before extraction');
  assert.ok(journey.indexOf(verify) < journey.indexOf(run));
});

test('installer journey artifacts use safe names and preserve redacted command logs', () => {
  const workflow = load(readFileSync(path.join(root, '.github/workflows/reusable-installer-journey.yml'), 'utf8'));
  const upload = workflow.jobs.journey.steps.find((step) => step.uses?.startsWith('actions/upload-artifact@'));
  const sanitizer = workflow.jobs.journey.steps.find((step) => step.id === 'artifact-name');
  assert.equal(sanitizer.if, 'always()');
  assert.equal(sanitizer.env.MATRIX_OS, '${{ matrix.os }}');
  assert.equal(sanitizer.env.MATRIX_CASE, '${{ matrix.case.selector }}');
  assert.equal(sanitizer.env.MATRIX_MODE, '${{ matrix.case.mode }}');
  assert.equal(upload.with.name, '${{ steps.artifact-name.outputs.name }}');
  assert.match(upload.with.path, /\.journey\/reports\/invocations\/\*\*/);
  assert.doesNotMatch(upload.with.path, /container-outcomes\.json|containers\/\*\*/);
});

test('reusable installer workflow runs the dist-free journey preflight before producer builds', () => {
  const workflow = load(readFileSync(path.join(root, '.github/workflows/reusable-installer-journey.yml'), 'utf8'));
  const steps = workflow.jobs.prepare.steps;
  const preflight = steps.findIndex((step) => step.name === 'Run journey static preflight');
  const producerBuild = steps.findIndex((step) => step.name === 'Build kb-devkit');
  const fullCaseValidation = steps.findIndex((step) => step.name === 'Validate QA cases and test claims');

  assert.ok(preflight >= 0, 'the journey preflight is present');
  assert.ok(preflight < producerBuild, 'static failures are found before producer builds');
  assert.ok(fullCaseValidation > producerBuild, 'the full built-CLI QA validation remains after the build');
  assert.equal(steps[preflight].run, 'bash e2e/journey/static-preflight.sh');
});

// case: S-261.2
test('native macOS smoke entry installs the candidate and runs the installed CLI', () => {
  const commands = nativeInstallCommands({ workspace: '/workspace', tempRoot: '/tmp/native', platformRoot: '/tmp/platform', registryUrl: 'http://127.0.0.1:49183', binarySource: 'http://127.0.0.1:49184' });
  const smokeScript = readFileSync(path.join(root, 'e2e/journey/native-macos-smoke.sh'), 'utf8');
  assert.match(smokeScript, /node_major=.*process\.versions\.node/);
  assert.match(smokeScript, /command -v corepack/);
  assert.match(smokeScript, /command -v pnpm/);
  assert.deepEqual(commands.map(({ command, args, cwd }) => [command, args, cwd]), [
    ['make', ['build', 'BINARY=/tmp/native/kb-create'], '/workspace/tools/kb-create'],
    ['/tmp/native/kb-create', [
      'install', '--json', '--index', '/workspace/.journey/release/journey-candidate/release-index.json',
      '--platform-root', '/tmp/platform', '--project-root', '/workspace', '--scenario', 'explore',
      '--scenario-answers', '{"access.mode":"local"}', '--registry', 'http://127.0.0.1:49183',
      '--binary-source', 'http://127.0.0.1:49184',
    ], '/workspace'],
    ['/tmp/native/kb', ['--version'], '/tmp/native'],
    ['/tmp/native/kb', ['commit', '--help'], '/tmp/native'],
    ['/tmp/native/kb', ['project', 'add', '/workspace', '--json'], '/tmp/native'],
    ['/tmp/native/kb', ['marketplace', 'plugins', 'doctor', '--scope', 'platform', '--json'], '/tmp/native'],
  ]);
  const install = commands[1];
  assert.equal(install.args[install.args.indexOf('--platform-root') + 1], '/tmp/platform');
});

// case: S-261.2
test('shared candidate services start, publish, and clean up the native origin and registry', () => {
  const fixture = temporaryDirectory('journey-candidate-services-');
  const bin = path.join(fixture, 'bin');
  mkdirSync(bin);
  const pids = path.join(fixture, 'service-pids');
  const publish = path.join(fixture, 'publish-call');
  const candidateIndex = path.join(root, '.journey/release/journey-candidate/release-index.json');
  const candidateDir = path.dirname(candidateIndex);
  const createdCandidateIndex = !existsSync(candidateIndex);
  if (createdCandidateIndex) {
    mkdirSync(candidateDir, { recursive: true });
    writeFileSync(candidateIndex, '{"schema":"kb.create.release-index/v1","entries":[]}\n');
  }
  writeFileSync(path.join(bin, 'python3'), '#!/bin/sh\n'
    + 'printf "%s\\n" "$$" >> "$SERVICE_PIDS"\n'
    + 'port_file=""\n'
    + 'while [ "$#" -gt 0 ]; do\n'
    + '  if [ "$1" = "--port-file" ]; then shift; port_file="$1"; fi\n'
    + '  shift\n'
    + 'done\n'
    + 'if [ -n "$port_file" ]; then printf "49184\\n" > "$port_file"; fi\n'
    + 'sleep 3600 & child=$!\n'
    + `trap 'kill "$child" 2>/dev/null || true; wait "$child" 2>/dev/null || true; exit 0' TERM INT\n`
    + 'wait "$child"\n', { mode: 0o755 });
  writeFileSync(path.join(bin, 'curl'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(path.join(bin, 'sudo'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(path.join(bin, 'docker'), '#!/bin/sh\n'
    + 'case "$*" in\n'
    + "  *'compose version') exit 0 ;;\n"
    + "  *' run --rm --no-deps --entrypoint sh verdaccio -s -- /verdaccio/storage') cat >/dev/null; exit 0 ;;\n"
    + "  *' up -d --wait verdaccio') exit 0 ;;\n"
    + "  *' port verdaccio 4873') printf '127.0.0.1:49183\\n'; exit 0 ;;\n"
    + "  *' stop verdaccio') exit 0 ;;\n"
    + 'esac\nexit 97\n', { mode: 0o755 });
  writeFileSync(path.join(bin, 'sh'), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$PUBLISH_CALL"\nexit 0\n', { mode: 0o755 });
  try {
    const result = spawnSync('/bin/bash', ['-e', '-c', 'source "$1"; source "$2"; journey_compose_init "$PWD"; trap "journey_stop_host_services" EXIT; journey_start_host_services; journey_stop_host_services; trap - EXIT', 'candidate-services-test', path.join(root, 'e2e/compose-owner.sh'), path.join(root, 'e2e/journey/candidate-services.sh')], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: fixture, SERVICE_PIDS: pids, PUBLISH_CALL: publish },
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(readFileSync(publish, 'utf8'), /e2e\/publisher\/publish\.sh/);
    assert.equal(readdirSync(fixture).some((entry) => entry.startsWith('kb-journey-host-services.')), false);
    for (const pid of readFileSync(pids, 'utf8').trim().split('\n')) {
      assert.notEqual(spawnSync('kill', ['-0', pid]).status, 0, `service process ${pid} must be stopped`);
    }
  } finally {
    if (createdCandidateIndex) {
      rmSync(candidateIndex, { force: true });
      try { rmSync(candidateDir); } catch {}
      try { rmSync(path.dirname(candidateDir)); } catch {}
      try { rmSync(path.dirname(path.dirname(candidateDir))); } catch {}
    }
  }
});
