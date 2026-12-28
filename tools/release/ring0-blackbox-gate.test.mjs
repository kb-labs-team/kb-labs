import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IMAGE_NAMES } from './create-image-manifest.mjs';
import { renderPinnedComposeOverride } from './ghcr-digest-guard.mjs';
import {
  COMPOSE_STEPS,
  REQUIRED_CLI_STEPS,
  RING0_SCHEMA,
  ROLLBACK_SLA_MS,
  assertScrubbedEnv,
  buildCleanEnv,
  buildOfflineEnv,
  runRing0Gate,
} from './ring0-blackbox-gate.mjs';

const scriptPath = fileURLToPath(new URL('./ring0-blackbox-gate.mjs', import.meta.url));
const workflowRaw = readFileSync(
  new URL('../../.github/workflows/release-ring0-gate.yml', import.meta.url),
  'utf8',
);

function makePinnedCompose() {
  const images = Object.fromEntries(
    IMAGE_NAMES.map((name, idx) => [name, `ghcr.io/kb-labs-team/${name}@sha256:${String(idx).padStart(64, 'a')}`]),
  );
  return renderPinnedComposeOverride(images);
}

// case: S-467.3
test('buildCleanEnv scrubs every KB_CREATE_* env var and buildOfflineEnv blocks outbound HTTP/HTTPS', () => {
  const { env, scrubbedKeys } = buildCleanEnv(
    {
      PATH: '/usr/bin:/bin',
      HOME: '/Users/real-user',
      KB_CREATE_CHANNEL: 'canary',
      KB_CREATE_RELEASE_INDEX: '/tmp/fake.json',
      kb_create_download_base_url: 'http://evil.local',
      UNRELATED_VAR: 'keep-me',
    },
    {
      homeDir: '/tmp/clean-home',
      pnpmStoreDir: '/tmp/empty-pnpm-store',
    },
  );
  assert.deepEqual(scrubbedKeys.sort(), [
    'KB_CREATE_CHANNEL',
    'KB_CREATE_RELEASE_INDEX',
    'kb_create_download_base_url',
  ]);
  assert.equal(env.HOME, '/tmp/clean-home');
  assert.equal(env.PNPM_STORE_DIR, '/tmp/empty-pnpm-store');
  assert.equal(env.npm_config_store_dir, '/tmp/empty-pnpm-store');
  assert.equal(env.UNRELATED_VAR, 'keep-me');
  assert.ok(env.PATH.startsWith('/tmp/clean-home/.local/bin:'));
  assert.doesNotThrow(() => assertScrubbedEnv(env));
  assert.throws(() => assertScrubbedEnv({ ...env, KB_CREATE_FOO: '1' }), /KB_CREATE_FOO/);

  const offlineEnv = buildOfflineEnv({ ...env, HTTPS_PROXY: 'http://real-proxy:8080', NO_PROXY: '*' });
  assert.equal(offlineEnv.HTTP_PROXY, 'http://127.0.0.1:1');
  assert.equal(offlineEnv.HTTPS_PROXY, 'http://127.0.0.1:1');
  assert.equal(offlineEnv.ALL_PROXY, 'http://127.0.0.1:1');
  assert.equal(offlineEnv.NO_PROXY, '');
  assert.equal(offlineEnv.npm_config_offline, 'true');
});

// case: S-467.3
test('runRing0Gate executes full lifecycle with absolute paths, --external link, version checks, effective compose config, and offline rollback SLA', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-ring0-full-'));
  try {
    const baseCompose = join(dir, 'docker-compose.backend.yml');
    writeFileSync(baseCompose, 'services: {}\n');
    const calls = [];
    let currentVersion = '1.7.0';
    let clock = 1000;

    const report = await runRing0Gate({
      mode: 'full',
      channel: 'stable',
      targetVersion: '1.8.0',
      previousVersion: '1.7.0',
      installScript: 'tools/kb-create/install.sh',
      baseComposeFile: baseCompose,
      composeYaml: makePinnedCompose(),
      baseEnv: {
        PATH: '/usr/bin:/bin',
        KB_CREATE_CHANNEL: 'canary',
        KB_CREATE_DOWNLOAD_BASE_URL: 'https://override.example',
      },
      now: () => clock,
      runCommand: async (step, cmd, args, opts) => {
        assertScrubbedEnv(opts.env);
        calls.push({ step, cmd, args, env: opts.env });
        if (step === 'install') {
          assert.ok(isAbsolute(args[0]), 'install script path must be resolved to absolute path');
        }
        if (step === 'apply_previous') {
          currentVersion = '1.7.0';
        }
        if (step === 'update_from_previous' || step === 'update_again') {
          currentVersion = '1.8.0';
        }
        if (step === 'offline_rollback') {
          assert.equal(opts.env.HTTP_PROXY, 'http://127.0.0.1:1');
          assert.equal(opts.env.HTTPS_PROXY, 'http://127.0.0.1:1');
          assert.deepEqual(args, ['rollback', '--yes', '--json']);
          currentVersion = '1.7.0';
          clock += 2400;
          return { exitCode: 0, stdout: '{"ok":true}', stderr: '' };
        }
        clock += 50;
        if (args[0] === 'status' && args[1] === '--json') {
          return { exitCode: 0, stdout: JSON.stringify({ installedVersion: currentVersion }), stderr: '' };
        }
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
      checkHttpHealth: async () => ({ ok: true, status: 200, body: { status: 'ok' } }),
    });

    assert.equal(report.schema, RING0_SCHEMA);
    assert.equal(report.status, 'passed');
    assert.equal(report.passed, true);
    assert.equal(report.rollbackWithinSla, true);
    assert.equal(report.rollbackElapsedMs, 2400);
    assert.equal(report.rollbackSlaMs, ROLLBACK_SLA_MS);
    assert.deepEqual(report.steps.map((s) => s.step), [...REQUIRED_CLI_STEPS, ...COMPOSE_STEPS]);

    const linkCall = calls.find((c) => c.step === 'local_link');
    assert.ok(linkCall.args.includes('--external'), 'absolute local link path must pass --external');
    assert.ok(isAbsolute(linkCall.args[2]), 'local link path must be absolute');

    const updateCall = calls.find((c) => c.step === 'update_from_previous');
    assert.deepEqual(updateCall.args, ['update']);

    const cfgCall = calls.find((c) => c.step === 'compose_validate_effective_config');
    assert.ok(cfgCall.args.includes(baseCompose));
    assert.ok(cfgCall.args.includes('config'));

    const healthStep = report.steps.find((s) => s.step === 'compose_first_login_health');
    assert.equal(healthStep.status, 'passed');
    assert.equal(healthStep.httpStatus, 200);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// case: S-467.3
test('runRing0Gate fails on missing previousVersion, version mismatch, and rollback SLA breach', async () => {
  await assert.rejects(
    () => runRing0Gate({ mode: 'cli', targetVersion: '1.8.0' }),
    /previousVersion/,
  );

  const mismatchReport = await runRing0Gate({
    mode: 'cli',
    channel: 'stable',
    targetVersion: '1.8.0',
    previousVersion: '1.7.0',
    runCommand: async (_step, _cmd, args) => {
      if (args[0] === 'status') {
        return { exitCode: 0, stdout: JSON.stringify({ installedVersion: '1.6.0' }), stderr: '' };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '' };
    },
  });
  assert.equal(mismatchReport.passed, false);
  assert.equal(mismatchReport.failedStep, 'verify_previous_version');
  assert.match(mismatchReport.error, /RING0_VERSION_MISMATCH/);

  let clock = 0;
  let version = '1.7.0';
  const slowReport = await runRing0Gate({
    mode: 'cli',
    channel: 'stable',
    targetVersion: '1.8.0',
    previousVersion: '1.7.0',
    now: () => clock,
    runCommand: async (step, _cmd, args) => {
      if (step === 'update_from_previous') version = '1.8.0';
      if (step === 'offline_rollback') {
        version = '1.7.0';
        clock += 10_500;
        return { exitCode: 0, stdout: '{}', stderr: '' };
      }
      clock += 10;
      if (args[0] === 'status') {
        return { exitCode: 0, stdout: JSON.stringify({ installedVersion: version }), stderr: '' };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '' };
    },
  });
  assert.equal(slowReport.status, 'failed');
  assert.equal(slowReport.failedStep, 'offline_rollback');
  assert.equal(slowReport.rollbackWithinSla, false);
  assert.match(slowReport.error, /RING0_ROLLBACK_SLA_EXCEEDED/);
});

// case: S-467.3
test('runRing0Gate always runs teardown after failed Compose boot and fails verdict when teardown fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-ring0-compose-'));
  try {
    const baseCompose = join(dir, 'docker-compose.backend.yml');
    writeFileSync(baseCompose, 'services: {}\n');

    const unpinnedReport = await runRing0Gate({
      mode: 'compose',
      channel: 'stable',
      targetVersion: '1.8.0',
      baseComposeFile: baseCompose,
      composeYaml: makePinnedCompose().replace(/@sha256:[a-f0-9]{64}/, ':latest'),
      runCommand: async () => {
        throw new Error('should not invoke docker compose on unpinned YAML');
      },
    });
    assert.equal(unpinnedReport.passed, false);
    assert.equal(unpinnedReport.failedStep, 'compose_validate_pinned');

    const stepsCalled = [];
    const bootFailReport = await runRing0Gate({
      mode: 'compose',
      channel: 'stable',
      targetVersion: '1.8.0',
      baseComposeFile: baseCompose,
      composeYaml: makePinnedCompose(),
      runCommand: async (step) => {
        stepsCalled.push(step);
        if (step === 'compose_boot') return { exitCode: 1, stdout: '', stderr: 'container unhealthy' };
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
    });
    assert.equal(bootFailReport.passed, false);
    assert.equal(bootFailReport.failedStep, 'compose_boot');
    assert.deepEqual(stepsCalled, ['compose_validate_effective_config', 'compose_boot', 'compose_teardown']);

    const teardownFailReport = await runRing0Gate({
      mode: 'compose',
      channel: 'stable',
      targetVersion: '1.8.0',
      baseComposeFile: baseCompose,
      composeYaml: makePinnedCompose(),
      runCommand: async (step) => {
        if (step === 'compose_teardown') return { exitCode: 1, stdout: '', stderr: 'network stuck' };
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
      checkHttpHealth: async () => ({ ok: true, status: 200, body: 'ok' }),
    });
    assert.equal(teardownFailReport.passed, false);
    assert.equal(teardownFailReport.failedStep, 'compose_teardown');
    assert.match(teardownFailReport.error, /network stuck/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// case: S-467.3
test('real subprocess invocation resolves relative install.sh and compose paths before switching cwd to clean HOME', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-ring0-subproc-'));
  try {
    const binDir = join(dir, 'bin');
    const relDir = join(dir, 'rel');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(relDir, { recursive: true });

    const installScript = join(relDir, 'install.sh');
    writeFileSync(installScript, '#!/bin/sh\n[ "$1" = "--channel" ] || exit 1\necho "installed"\n');
    chmodSync(installScript, 0o755);

    const stateFile = join(dir, 'version.txt');
    writeFileSync(stateFile, '1.7.0');

    const kbCreate = join(binDir, 'kb-create');
    writeFileSync(
      kbCreate,
      `#!/bin/sh
case "$1" in
  apply) echo "1.7.0" > "${stateFile}" ;;
  update) echo "1.8.0" > "${stateFile}" ;;
  rollback)
    [ "$2" = "--yes" ] || exit 2
    [ "$HTTP_PROXY" = "http://127.0.0.1:1" ] || exit 3
    echo "1.7.0" > "${stateFile}"
    ;;
  status) printf '{"installedVersion":"%s"}\\n' "$(cat "${stateFile}")" ;;
  *) exit 1 ;;
esac
`,
    );
    chmodSync(kbCreate, 0o755);

    const kb = join(binDir, 'kb');
    writeFileSync(
      kb,
      `#!/bin/sh
if [ "$1" = "marketplace" ] && [ "$2" = "link" ]; then
  [ "$4" = "--external" ] || exit 4
fi
echo "ok"
`,
    );
    chmodSync(kb, 0o755);

    const reportPath = join(dir, 'report.json');
    const res = spawnSync(
      process.execPath,
      [
        scriptPath,
        '--mode', 'cli',
        '--channel', 'stable',
        '--version', '1.8.0',
        '--previous-version', '1.7.0',
        '--install-script', 'rel/install.sh',
        '--report', 'report.json',
      ],
      {
        cwd: dir,
        env: {
          PATH: `${binDir}:${process.env.PATH}`,
          KB_CREATE_CHANNEL: 'canary',
        },
        encoding: 'utf8',
      },
    );
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    assert.equal(report.status, 'passed');
    assert.equal(report.passed, true);
    assert.equal(report.rollbackWithinSla, true);
    assert.deepEqual(report.scrubbedEnvKeys, ['KB_CREATE_CHANNEL']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// case: S-467.3
test('dry-run CLI reports status dry-run with passed: false and workflow validates mode inputs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-ring0-dryrun-'));
  try {
    const composePath = join(dir, 'docker-compose.pinned.yml');
    const reportPath = join(dir, 'ring0-report.json');
    writeFileSync(composePath, makePinnedCompose());
    execFileSync(
      process.execPath,
      [
        scriptPath,
        '--mode', 'full',
        '--channel', 'stable',
        '--version', '1.8.0',
        '--previous-version', '1.7.0',
        '--compose-file', composePath,
        '--report', reportPath,
        '--dry-run',
      ],
      {
        env: { ...process.env, KB_CREATE_CHANNEL: 'canary', KB_CREATE_FOO: 'bar' },
      },
    );
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    assert.equal(report.schema, RING0_SCHEMA);
    assert.equal(report.status, 'dry-run');
    assert.equal(report.passed, false);
    assert.ok(report.scrubbedEnvKeys.includes('KB_CREATE_CHANNEL'));
    assert.ok(report.scrubbedEnvKeys.includes('KB_CREATE_FOO'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  assert.match(workflowRaw, /^on:\n  workflow_dispatch:/m);
  assert.match(workflowRaw, /\n  workflow_call:\n/);
  assert.match(workflowRaw, /Validate mode-specific required inputs/);
  assert.match(workflowRaw, /--base-compose-file infra\/docker-compose\.backend\.yml/);
  assert.match(workflowRaw, /ring0-blackbox-gate\.mjs/);
  assert.doesNotMatch(workflowRaw, /secrets\.(?!GITHUB_TOKEN\b)[A-Z0-9_]+/);
  const usesRefs = [...workflowRaw.matchAll(/uses:\s+([^\s#]+)/g)].map((m) => m[1]);
  assert.ok(usesRefs.length >= 2);
  for (const ref of usesRefs) {
    assert.match(ref, /^[^@]+@[a-f0-9]{40}$/, `unpinned action: ${ref}`);
  }
});
