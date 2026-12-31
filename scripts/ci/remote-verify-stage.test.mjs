import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { cacheRecord, runStage } from './remote-verify-stage.mjs';

const profile = JSON.parse(readFileSync(new URL('./verification-profile.json', import.meta.url), 'utf8'));
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// case: S-310.7
test('remote workspace build receives only the automatic build package selection', async () => {
  let invocation;
  const result = await runStage({
    stage: profile.buildStage,
    packages: ['@fixture/core', '@fixture/plugin'],
    selectedPackageCount: 2,
    runCommand: async (command, args) => {
      invocation = [command, args];
      return { status: 0, stdout: JSON.stringify({ ok: true, data: {
        results: [
          { Package: '@fixture/core', Task: 'build', OK: true },
          { Package: '@fixture/plugin', Task: 'build', OK: true },
        ],
        summary: { scheduled: 2, cached: 0, passed: 2, failed: 0, blocked: 0, notAffected: 0, skippedManual: 0 },
      } }), stderr: '' };
    },
  });

  assert.deepEqual(invocation, ['./tools/kb-devkit/kb-devkit', ['run', 'build', '--packages', '@fixture/core,@fixture/plugin', '--json']]);
  assert.equal(result.status, 'pass');
  assert.deepEqual(result.devkitTaskCache, {
    scheduled: 2, cached: 0, executed: 2, blocked: 0, notAffected: 0, skippedManual: 0, skippedBuildPackages: null,
  });
});

// case: S-310.7
test('remote workspace build treats an empty automatic selection as no work', async () => {
  let invoked = false;
  const result = await runStage({
    stage: profile.buildStage,
    packages: [],
    selectedPackageCount: 0,
    runCommand: async () => { invoked = true; throw new Error('empty build selection must not invoke kb-devkit'); },
  });

  assert.equal(invoked, false);
  assert.equal(result.status, 'pass');
  assert.equal(result.selectedPackageCount, 0);
  assert.match(result.logTail, /selected no affected workspace packages/);
});

test('journey workspace build passes no concurrency of its own and streams affected builds', async () => {
  let invocation;
  const result = await runStage({
    stage: profile.buildStage,
    packages: [],
    selectedPackageCount: 0,
    affectedBuild: true,
    cache: { pnpm: 'false', go: 'false', devkit: '', devkitMode: 'read-write' },
    runCommand: async (command, args) => {
      invocation = [command, args];
      return { status: 0, stdout: JSON.stringify({ ok: true, data: {
        results: [{ Package: '@fixture/a', Task: 'build', OK: true, Cached: true }],
        summary: { scheduled: 1, cached: 1, passed: 0, failed: 0, blocked: 0, notAffected: 0, skippedManual: 0 },
        skippedBuilds: [],
      } }), stderr: '' };
    },
  });

  assert.deepEqual(invocation, ['./tools/kb-devkit/kb-devkit', ['run', 'build', '--affected', '--json']]);
  assert.equal(result.status, 'pass');
  assert.equal(result.selectedPackageCount, 1);
  assert.deepEqual(result.cache, { pnpm: 'miss-or-restore-prefix', go: 'miss-or-restore-prefix', devkit: 'miss' });
  assert.deepEqual(result.devkitTaskCache, {
    scheduled: 1, cached: 1, executed: 0, blocked: 0, notAffected: 0, skippedManual: 0, skippedBuildPackages: 0,
  });
});

test('workspace build distinguishes disabled and uninstrumented CAS status', async () => {
  const result = await runStage({
    stage: profile.buildStage,
    packages: [],
    selectedPackageCount: 0,
    affectedBuild: true,
    cache: { devkit: '', devkitMode: 'off' },
    runCommand: async () => ({
      status: 0,
      stdout: JSON.stringify({ ok: true, data: { results: [{ Package: '@fixture/a', Task: 'build', OK: true }] } }),
      stderr: '',
    }),
  });

  assert.equal(result.cache.devkit, 'disabled');
  assert.equal(result.devkitTaskCache, null);
  assert.equal(result.devkitCasSizeBytes, null);
});

test('DevKit cache metadata distinguishes exact hit, prefix restore, miss, disabled, and unavailable', () => {
  assert.deepEqual(cacheRecord({ pnpm: 'false', go: 'true', devkit: 'true', devkitMode: 'read-write' }), {
    pnpm: 'miss-or-restore-prefix', go: 'exact-hit', devkit: 'exact-hit',
  });
  assert.equal(cacheRecord({ devkit: 'false', devkitMode: 'read-write' }).devkit, 'restore-prefix-hit');
  assert.equal(cacheRecord({ devkit: '', devkitMode: 'read-write' }).devkit, 'miss');
  assert.equal(cacheRecord({ devkit: '', devkitMode: 'off' }).devkit, 'disabled');
  assert.equal(cacheRecord({}).devkit, 'unavailable');
});

test('workspace build records the on-disk shared CAS bytes excluding temporary files', async () => {
  const storePath = mkdtempSync(path.join(os.tmpdir(), 'kb-devkit-cas-metrics-'));
  try {
    mkdirSync(path.join(storePath, 'objects'));
    mkdirSync(path.join(storePath, 'tasks'));
    mkdirSync(path.join(storePath, 'tmp'));
    writeFileSync(path.join(storePath, 'objects', 'object'), 'abc');
    writeFileSync(path.join(storePath, 'tasks', 'manifest'), '12345');
    writeFileSync(path.join(storePath, 'tmp', 'temporary'), 'ignored');
    const result = await runStage({
      stage: profile.buildStage,
      packages: [],
      selectedPackageCount: 0,
      affectedBuild: true,
      devkitCacheStorePath: storePath,
      runCommand: async () => ({
        status: 0,
        stdout: JSON.stringify({ ok: true, data: { results: [{ Package: '@fixture/a', Task: 'build', OK: true }] } }),
        stderr: '',
      }),
    });

    assert.equal(result.devkitCasSizeBytes, 8);
  } finally {
    rmSync(storePath, { recursive: true, force: true });
  }
});

test('workspace build reports task cache as unavailable when DevKit omits its summary', async () => {
  const result = await runStage({
    stage: profile.buildStage,
    packages: [],
    selectedPackageCount: 0,
    affectedBuild: true,
    runCommand: async () => ({ status: 0, stdout: JSON.stringify({ ok: true, data: { results: [{ Package: '@fixture/a', Task: 'build', OK: true }] } }), stderr: '' }),
  });

  assert.equal(result.devkitTaskCache, null);
  assert.equal(result.cache.devkit, 'unavailable');
});

async function withRemotePrebuiltDist(value, fn) {
  const previous = process.env.REMOTE_PREBUILT_DIST;
  if (value === undefined) {
    delete process.env.REMOTE_PREBUILT_DIST;
  } else {
    process.env.REMOTE_PREBUILT_DIST = value;
  }
  try {
    return await fn();
  } finally {
    if (previous === undefined) {
      delete process.env.REMOTE_PREBUILT_DIST;
    } else {
      process.env.REMOTE_PREBUILT_DIST = previous;
    }
  }
}

// case: S-262.7
test('workspace package shard uses kb-devkit and records a stage result with elapsed time', async () => {
  await withRemotePrebuiltDist(undefined, async () => {
    let now = 1_000;
    let invocation;
    const result = await runStage({
      stage: profile.packageTestStage,
      packageNames: ['@kb-labs/core', '@kb-labs/cli'],
      selectedPackageCount: 41,
      shard: 3,
      runCommand: async (command, args) => {
        invocation = [command, args];
        now += 250;
        return {
          status: 0,
          stdout: JSON.stringify({ ok: true, data: { results: [{ Package: '@kb-labs/core', Task: 'test', OK: true }] } }),
          stderr: '',
        };
      },
      now: () => now,
    });

    assert.deepEqual(invocation, ['./tools/kb-devkit/kb-devkit', ['run', 'test', '--packages', '@kb-labs/core,@kb-labs/cli', '--concurrency', '1', '--json']]);
    assert.equal(result.name, `${profile.packageTestStage}:shard-3`);
    assert.deepEqual(result.packages, ['@kb-labs/core', '@kb-labs/cli']);
    assert.equal(result.status, 'pass');
    assert.equal(result.durationMs, 250);
    assert.equal(result.selectedPackageCount, 2);
  });
});

// case: S-262.7
test('workspace package shard uses --no-deps and concurrency 2 when REMOTE_PREBUILT_DIST=1', async () => {
  await withRemotePrebuiltDist('1', async () => {
    let invocation;
    const result = await runStage({
      stage: profile.packageTestStage,
      packageNames: ['@kb-labs/core', '@kb-labs/cli'],
      selectedPackageCount: 2,
      shard: 1,
      runCommand: async (command, args) => {
        invocation = [command, args];
        return {
          status: 0,
          stdout: JSON.stringify({ ok: true, data: { results: [{ Package: '@kb-labs/core', Task: 'test', OK: true }] } }),
          stderr: '',
        };
      },
    });

    assert.deepEqual(invocation, [
      './tools/kb-devkit/kb-devkit',
      ['run', 'test', '--packages', '@kb-labs/core,@kb-labs/cli', '--no-deps', '--concurrency', '2', '--json'],
    ]);
    assert.equal(result.status, 'pass');
  });
});

// case: S-262.7
test('remote host-app test shard builds fixture packages before running integration tests', async () => {
  await withRemotePrebuiltDist(undefined, async () => {
    const invocations = [];
    const result = await runStage({
      stage: profile.packageTestStage,
      packageNames: ['@kb-labs/host-app'],
      selectedPackageCount: 1,
      shard: 1,
      runCommand: async (command, args) => {
        invocations.push([command, args]);
        if (args[1] === 'build') {
          const packages = args[3].split(',');
          return {
            status: 0,
            stdout: JSON.stringify({ ok: true, data: {
              results: packages.map((Package) => ({ Package, Task: 'build', OK: true })),
              summary: { scheduled: packages.length, cached: 0, passed: packages.length, failed: 0, blocked: 0 },
            } }),
            stderr: '',
          };
        }
        return {
          status: 0,
          stdout: JSON.stringify({ ok: true, data: { results: [{ Package: '@kb-labs/host-app', Task: 'test', OK: true }] } }),
          stderr: '',
        };
      },
    });

    assert.equal(invocations.length, 2);
    assert.deepEqual(invocations[0].slice(0, 2), [
      './tools/kb-devkit/kb-devkit',
      ['run', 'build', '--packages', invocations[0][1][3], '--concurrency', '2', '--json'],
    ]);
    assert.match(invocations[0][1][3], /@kb-labs\/commit/);
    assert.match(invocations[0][1][3], /@kb-labs\/adapters-fs/);
    assert.deepEqual(invocations[1], [
      './tools/kb-devkit/kb-devkit', ['run', 'test', '--packages', '@kb-labs/host-app', '--concurrency', '1', '--json'],
    ]);
    assert.equal(result.status, 'pass');
  });
});

// case: S-262.7
test('remote package shard refuses to run tests when a fixture build fails', async () => {
  let testInvoked = false;
  const result = await runStage({
    stage: profile.packageTestStage,
    packageNames: ['@kb-labs/host-app'],
    selectedPackageCount: 1,
    shard: 1,
    runCommand: async (_command, args) => {
      if (args[1] === 'test') {
        testInvoked = true;
        return { status: 0, stdout: '', stderr: '' };
      }
      return {
        status: 1,
        stdout: JSON.stringify({ ok: false, data: {
          results: [{ Package: '@kb-labs/commit', Task: 'build', OK: false, ExitCode: 1, Stderr: 'fixture build failed' }],
          summary: { scheduled: 1, cached: 0, passed: 0, failed: 1, blocked: 0 },
        } }),
        stderr: 'fixture build failed',
      };
    },
  });

  assert.equal(testInvoked, false);
  assert.equal(result.status, 'fail');
  assert.ok(result.failures.some((failure) => failure.includes('test fixture prerequisite build')));
  assert.ok(result.failures.some((failure) => failure.includes('@kb-labs/commit')));
});

// case: S-262.7
test('workspace package shard fails with the selected package when DevKit schedules no test task', async () => {
  const packageName = '@kb-labs/marketplace-registry';
  const result = await runStage({
    stage: profile.packageTestStage,
    packageNames: [packageName],
    selectedPackageCount: 1,
    shard: 1,
    runCommand: async () => ({
      status: 0,
      stdout: JSON.stringify({
        ok: true,
        data: {
          elapsed: '3.2s',
          results: null,
          summary: { scheduled: 0, passed: 0, failed: 0, cached: 0, blocked: 0, notAffected: 0, blockedTasks: [] },
        },
      }),
      stderr: '',
    }),
  });

  assert.equal(result.status, 'fail');
  assert.match(result.failures.join('\n'), /scheduled no test tasks.*@kb-labs\/marketplace-registry/i);
});

// case: S-277.2
test('candidate internal-tool lane builds, tests, and checks each selected package', async () => {
  const invocations = [];
  const result = await runStage({
    stage: 'internal-tool-tests',
    packageNames: ['kb-runner'],
    selectedPackageCount: 4,
    shard: 1,
    runCommand: async (command, args) => {
      invocations.push([command, args]);
      return { status: 0, stdout: '{"ok":true}', stderr: '' };
    },
    now: (() => { let value = 0; return () => value += 10; })(),
  });

  assert.deepEqual(invocations, [
    ['./tools/kb-devkit/kb-devkit', ['run', 'build', '--packages', 'kb-runner', '--concurrency', '1', '--json']],
    ['./tools/kb-devkit/kb-devkit', ['run', 'test', '--packages', 'kb-runner', '--concurrency', '1', '--json']],
    ['./tools/kb-devkit/kb-devkit', ['check', '--internal-tool-package', 'kb-runner', '--json']],
  ]);
  assert.equal(result.name, 'internal-tool-tests:shard-1');
  assert.equal(result.selectedPackageCount, 1);
  assert.equal(result.status, 'pass');
});

// case: S-277.1
test('internal-tool stage retains stdout-only JSON failure evidence', async () => {
  const result = await runStage({
    stage: 'internal-tool-tests',
    packageNames: ['kb-runner'],
    selectedPackageCount: 1,
    shard: 1,
    runCommand: async (_command, args) => args[0] === 'run' && args[1] === 'test'
      ? { status: 1, stdout: '{"ok":false,"failures":["runner_test.go: failed"]}', stderr: '' }
      : { status: 0, stdout: '{"ok":true}', stderr: '' },
  });

  assert.equal(result.status, 'fail');
  assert.equal(result.failures.length, 1);
  assert.match(result.failures[0], /runner_test\.go: failed/);
});

// case: S-277.1
test('internal-tool failure evidence decodes task output and stores plain quotes once', async () => {
  const taskOutput = 'FAIL: TestRunner ("agent", "scheduler")';
  const result = await runStage({
    stage: 'internal-tool-tests',
    packageNames: ['kb-runner'],
    selectedPackageCount: 1,
    shard: 1,
    runCommand: async (_command, args) => args[0] === 'run' && args[1] === 'test'
      ? {
        status: 1,
        stdout: JSON.stringify({
          ok: false,
          data: { results: [{ OK: false, Package: 'kb-runner', Task: 'test', Stdout: taskOutput, Stderr: '' }] },
        }),
        stderr: '',
      }
      : { status: 0, stdout: '{"ok":true}', stderr: '' },
  });

  assert.equal(result.status, 'fail');
  assert.ok(result.failures.some((failure) => failure.includes(taskOutput)));
  assert.ok(result.failures.every((failure) => !failure.includes('\\"')));
});

// case: S-277.1
test('internal-tool package-check failure remains fail with its stdout evidence', async () => {
  const invocations = [];
  const result = await runStage({
    stage: 'internal-tool-tests',
    packageNames: ['kb-runner'],
    selectedPackageCount: 1,
    shard: 1,
    runCommand: async (_command, args) => {
      invocations.push(args);
      return args[0] === 'check'
        ? { status: 1, stdout: '{"ok":false,"issues":[{"check":"runner-package-rule","message":"package check failed"}]}', stderr: '' }
        : { status: 0, stdout: '{"ok":true}', stderr: '' };
    },
  });

  assert.equal(result.status, 'fail');
  assert.match(result.failures.join('\n'), /runner-package-rule.*package check failed/);
  assert.ok(invocations.some((args) => args[0] === 'check' && args.includes('--internal-tool-package')));
});
// case: S-262.7
test('journey unit shard records its failure instead of losing it before artifact upload', async () => {
  const result = await runStage({
    stage: profile.buildDependentTestStages.candidate[0],
    selectedPackageCount: 41,
    runCommand: async () => ({ status: 1, stdout: '', stderr: 'test failure' }),
    now: (() => { let value = 0; return () => value += 10; })(),
  });

  assert.equal(result.status, 'fail');
  assert.match(result.logTail, /test failure/);
  assert.equal(result.durationMs, 10);
  assert.equal(result.selectedPackageCount, 41);
});

// case: S-262.7
test('failed kb-devkit task contributes the task log tail identified by structured JSON', async () => {
  const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), 'remote-stage-task-log-'));
  const fixtureRoot = path.join(temporaryRoot, 'workspace');
  const packageRoot = path.join(fixtureRoot, 'packages/site');
  const configPath = path.join(fixtureRoot, 'devkit.yaml');
  const binary = path.join(temporaryRoot, 'kb-devkit');
  const home = path.join(temporaryRoot, 'home');
  try {
    mkdirSync(packageRoot, { recursive: true });
    writeFileSync(path.join(fixtureRoot, 'package.json'), JSON.stringify({ workspaces: ['packages/*'] }));
    writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({ name: '@fixture/site' }));
    writeFileSync(configPath, [
      'workspace:',
      '  categories:',
      '    site:',
      '      match: ["packages/site"]',
      '      preset: node-lib',
      'tasks:',
      '  build:',
      '    - categories: [site]',
      `      command: 'sh -c "echo ENOENT: no such file or directory, mkdir .next/export; echo Error occurred prerendering page /404; exit 1"'`,
      '',
    ].join('\n'));
    initializeTrackedWorkspace(fixtureRoot);
    execFileSync('go', ['build', '-o', binary, '.'], { cwd: path.join(repoRoot, 'tools/kb-devkit'), stdio: 'pipe' });

    let invocation;
    let childEnvironment;
    const result = await runStage({
      stage: profile.buildStage,
      packages: ['@fixture/site'],
      selectedPackageCount: 1,
      runCommand: async (command, args, options) => {
        invocation = [command, args];
        childEnvironment = options.env;
        return spawnSync(binary, ['--config', configPath, ...args], {
          cwd: fixtureRoot,
          encoding: 'utf8',
          env: { ...process.env, ...options.env, NODE_OPTIONS: '', HOME: home },
        });
      },
      now: (() => { let value = 0; return () => value += 10; })(),
    });

    assert.deepEqual(invocation, ['./tools/kb-devkit/kb-devkit', ['run', 'build', '--packages', '@fixture/site', '--json']]);
    assert.deepEqual(childEnvironment, {});
    assert.equal(result.status, 'fail');
    assert.ok(result.failures.some((line) => line.includes('@fixture/site:build — command exited with code 1')));
    assert.ok(result.taskFailures[0].logTail.includes('Error occurred prerendering page /404'));
    assert.ok(result.logTail.includes('Error occurred prerendering page /404'));
    assert.ok(readFileSync(result.taskFailures[0].logPath, 'utf8').includes('ENOENT: no such file or directory, mkdir .next/export'));
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

// case: S-262.7
test('workspace build failures come from structured task errors, not streamed build output', async () => {
  const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), 'remote-stage-structured-errors-'));
  const fixtureRoot = path.join(temporaryRoot, 'workspace');
  const packagesRoot = path.join(fixtureRoot, 'packages');
  const configPath = path.join(fixtureRoot, 'devkit.yaml');
  const binary = path.join(temporaryRoot, 'kb-devkit');
  const packageNames = ['mind', 'release', 'qa', 'agents', 'commit', 'quality'].map((name) => `@kb-labs/${name}`);
  const diagnostic = 'Error [ERR_WORKER_OUT_OF_MEMORY]: Worker terminated due to reaching memory limit: JS heap out of memory';
  try {
    for (const [index, packageName] of packageNames.entries()) {
      const packageRoot = path.join(packagesRoot, String(index));
      mkdirSync(packageRoot, { recursive: true });
      writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({ name: packageName }));
    }
    writeFileSync(path.join(fixtureRoot, 'package.json'), JSON.stringify({ workspaces: ['packages/*'] }));
    writeFileSync(configPath, [
      'workspace:',
      '  categories:',
      '    app:',
      '      match: ["packages/*"]',
      '      preset: node-lib',
      'tasks:',
      '  build:',
      '    - categories: [app]',
      '      command: >-',
      `        node -e 'console.log("ESM dist/core/services.js.map 72.00 B"); console.error("${diagnostic}"); process.exit(1)'`,
      '',
    ].join('\n'));
    initializeTrackedWorkspace(fixtureRoot);
    execFileSync('go', ['build', '-o', binary, '.'], { cwd: path.join(repoRoot, 'tools/kb-devkit'), stdio: 'pipe' });

    const result = await runStage({
      stage: profile.buildStage,
      packages: packageNames,
      selectedPackageCount: packageNames.length,
      runCommand: async (command, args, options) => spawnSync(binary, ['--config', configPath, ...args], {
        cwd: fixtureRoot,
        encoding: 'utf8',
        env: { ...process.env, ...options.env, NODE_OPTIONS: '', HOME: path.join(temporaryRoot, 'home') },
      }),
    });

    assert.equal(result.status, 'fail');
    assert.equal(result.taskFailures.length, packageNames.length);
    assert.deepEqual(result.taskFailures.map((failure) => failure.package).sort(), packageNames.slice().sort());
    assert.ok(result.taskFailures.every((failure) => failure.task === 'build' && failure.exitCode === 1));
    assert.ok(result.taskFailures.every((failure) => failure.structuredResult.OK === false));
    assert.ok(result.taskFailures.every((failure) => failure.structuredResult.Package === failure.package));
    assert.ok(result.taskFailures.every((failure) => failure.structuredResult.Stderr.includes(diagnostic)));
    assert.deepEqual(result.failures.slice().sort(), packageNames.map((name) => `${name}:build — ${diagnostic}`).sort());
    assert.ok(result.taskFailures.every((failure) => failure.errorLine === diagnostic));
    assert.ok(!result.failures.some((failure) => failure.includes('ESM dist/core/services.js.map')));
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

function initializeTrackedWorkspace(root) {
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  execFileSync('git', ['add', '--all'], { cwd: root });
}
