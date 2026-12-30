import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { load } from 'js-yaml';
import { buildTmpPlans, discoverModules, parseShard, selectShard } from './go-module-suite.mjs';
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
test('nightly report generates the Release Readiness Scorecard artifact with zero legacy Python references', () => {
  const raw = readFileSync(path.join(root, '.github/workflows/nightly-user-journey.yml'), 'utf8');
  assert.doesNotMatch(raw, /e2e\/journey\//);
  const workflow = load(raw);
  const report = workflow.jobs.report;
  assert.equal(report.name, 'Release Readiness Scorecard');
  const scorecard = report.steps.find((step) => step.name === 'Generate kb-journey audit and Release Readiness Scorecard');
  assert.ok(scorecard, 'nightly workflow generates the Release Readiness Scorecard');
  assert.match(scorecard.run, /kb-journey audit/);
  assert.match(scorecard.run, /--studio-e2e-dir \.\.\/\.\.\/e2e\/studio/);
  assert.ok(report.steps.some((step) => step.uses?.startsWith('actions/upload-artifact@')
    && step.with?.name === 'nightly-user-journey-${{ github.run_id }}'));
});

// case: S-284.22
test('reusable installer journey delegates to Go kb-journey gates with zero legacy Python references', () => {
  const reusable = load(readFileSync(path.join(root, '.github/workflows/reusable-installer-journey.yml'), 'utf8'));
  assert.equal(reusable.jobs['kb-journey-gate'].uses, './.github/workflows/kb-journey-gate.yml');
  assert.equal(reusable.jobs['kb-journey-live'].uses, './.github/workflows/kb-journey-live-gate.yml');
  assert.doesNotMatch(readFileSync(path.join(root, '.github/workflows/reusable-installer-journey.yml'), 'utf8'), /e2e\/journey\//);

  const releaseCaller = load(readFileSync(path.join(root, '.github/workflows/release-build-candidate.yml'), 'utf8'));
  assert.equal(releaseCaller.jobs['live-journey-gate'].uses, './.github/workflows/kb-journey-live-gate.yml');
  assert.equal(releaseCaller.jobs['journey-gate'], undefined, 'redundant pre-build validate journey-gate is removed');
  const nightly = load(readFileSync(path.join(root, '.github/workflows/nightly-user-journey.yml'), 'utf8'));
  const nightlyJob = Object.values(nightly.jobs).find((candidate) => candidate.uses === './.github/workflows/reusable-installer-journey.yml');
  assert.ok(nightlyJob, 'nightly caller invokes the reusable installer journey');
  assert.equal(nightlyJob.with?.ref, '${{ github.sha }}', 'nightly caller pins installer verification to its triggering SHA');
});

test('buildTmpPlans deduplicates canonical /tmp bases and preserves distinct TMPDIR roots', () => {
  const realTmp = realpathSync('/tmp');
  assert.deepEqual(buildTmpPlans('/tmp'), [['one', '/tmp', 'kg-']]);
  assert.deepEqual(buildTmpPlans(realTmp), [['one', '/tmp', 'kg-']]);

  const distinct = temporaryDirectory('go-module-suite-distinct-tmp-');
  assert.deepEqual(buildTmpPlans(distinct), [
    ['one', '/tmp', 'kg-'],
    ['two', distinct, 'g-'],
  ]);
});

test('parseShard and selectShard partition modules deterministically and validate bounds', () => {
  assert.deepEqual(parseShard('1/3'), { index: 1, total: 3 });
  assert.deepEqual(parseShard('3/3'), { index: 3, total: 3 });
  for (const invalid of ['0/3', '4/3', '1/0', '01/3', 'abc', '1/3/1', '']) {
    assert.throws(() => parseShard(invalid), /Invalid --shard value/);
  }

  const modules = ['e', 'c', 'a', 'd', 'b'];
  const shards = [
    selectShard(modules, parseShard('1/3')),
    selectShard(modules, parseShard('2/3')),
    selectShard(modules, parseShard('3/3')),
  ];
  assert.deepEqual(shards, [['a', 'd'], ['b', 'e'], ['c']]);
  assert.deepEqual(shards.flat().sort(), ['a', 'b', 'c', 'd', 'e']);
});

test('suite runs once when TMPDIR resolves to /tmp and partitions modules with --shard', () => {
  const fixture = temporaryDirectory('go-module-suite-dedup-shard-');
  const moduleNames = ['alpha', 'beta', 'gamma'];
  for (const name of moduleNames) {
    const dir = path.join(fixture, 'modules', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'go.mod'), `module fixture/${name}\n\ngo 1.22\n`);
  }
  const registry = path.join(fixture, 'devkit.yaml');
  writeFileSync(registry, `workspace:\n  categories:\n    go-binary:\n      language: go\n      match:\n        - "modules/*"\n`);
  const invocations = path.join(fixture, 'go-invocations.jsonl');
  const fakeGo = path.join(fixture, 'go');
  writeFileSync(fakeGo, `#!/bin/sh\nmod=$(basename "$PWD")\nprintf '%s\\n' "{\\"args\\":\\"$*\\",\\"mod\\":\\"$mod\\",\\"goos\\":\\"$GOOS\\",\\"tmpdir\\":\\"$TMPDIR\\"}" >> "$GO_SUITE_LOG"\nif [ "$1" = list ]; then printf '%s\\n' "fixture/$mod"; fi\n`);
  assert.equal(spawnSync('chmod', ['+x', fakeGo]).status, 0);

  // With TMPDIR=/tmp, each module runs only once (no redundant variant two), while linux vet still runs.
  const dedup = spawnSync(process.execPath, [suite, '--registry', registry, '--root', fixture, '--go', fakeGo], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, TMPDIR: '/tmp', GO_SUITE_LOG: invocations },
  });
  assert.equal(dedup.status, 0, dedup.stderr || dedup.stdout);
  const calls = readFileSync(invocations, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(calls.filter((c) => c.args.startsWith('test ')).map((c) => c.mod), ['alpha', 'beta', 'gamma']);
  assert.deepEqual(calls.filter((c) => c.args.startsWith('vet ')).map((c) => c.mod), ['alpha', 'beta', 'gamma']);
  assert.ok(calls.filter((c) => c.args.startsWith('vet ')).every((c) => c.goos === 'linux'));

  // Sharding 1/2 and 2/2 partitions all 3 modules without overlap.
  const shardLog1 = path.join(fixture, 'shard1.jsonl');
  const shard1 = spawnSync(process.execPath, [suite, '--registry', registry, '--root', fixture, '--go', fakeGo, '--shard', '1/2'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, TMPDIR: '/tmp', GO_SUITE_LOG: shardLog1 },
  });
  assert.equal(shard1.status, 0, shard1.stderr || shard1.stdout);
  const shard2Log = path.join(fixture, 'shard2.jsonl');
  const shard2 = spawnSync(process.execPath, [suite, '--registry', registry, '--root', fixture, '--go', fakeGo, '--shard', '2/2'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, TMPDIR: '/tmp', GO_SUITE_LOG: shard2Log },
  });
  assert.equal(shard2.status, 0, shard2.stderr || shard2.stdout);
  const mods1 = readFileSync(shardLog1, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((c) => c.args.startsWith('test ')).map((c) => c.mod);
  const mods2 = readFileSync(shard2Log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((c) => c.args.startsWith('test ')).map((c) => c.mod);
  assert.deepEqual(mods1, ['alpha', 'gamma']);
  assert.deepEqual(mods2, ['beta']);

  // Empty shard (more shards than modules) succeeds cleanly without invoking go.
  const emptyLog = path.join(fixture, 'shard-empty.jsonl');
  const emptyShard = spawnSync(process.execPath, [suite, '--registry', registry, '--root', fixture, '--go', fakeGo, '--shard', '4/4'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, TMPDIR: '/tmp', GO_SUITE_LOG: emptyLog },
  });
  assert.equal(emptyShard.status, 0, emptyShard.stderr || emptyShard.stdout);
  assert.match(emptyShard.stdout, /No Go modules assigned to shard 4\/4/);
  assert.equal(existsSync(emptyLog), false);

  // Invalid shard fails before running go.
  const badShard = spawnSync(process.execPath, [suite, '--registry', registry, '--root', fixture, '--go', fakeGo, '--shard', '3/2'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, TMPDIR: '/tmp', GO_SUITE_LOG: emptyLog },
  });
  assert.notEqual(badShard.status, 0);
  assert.match(badShard.stderr, /Invalid --shard value/);
});
