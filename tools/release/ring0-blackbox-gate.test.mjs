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
  buildComposeEnv,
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
test('buildCleanEnv scrubs KB_CREATE_*, buildOfflineEnv blocks proxies, and buildComposeEnv supplies 4 required secrets', () => {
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
  assert.doesNotThrow(() => assertScrubbedEnv(env));
  assert.throws(() => assertScrubbedEnv({ ...env, KB_CREATE_FOO: '1' }), /KB_CREATE_FOO/);

  const offlineEnv = buildOfflineEnv({ ...env, HTTPS_PROXY: 'http://real-proxy:8080', NO_PROXY: '*' });
  assert.equal(offlineEnv.HTTP_PROXY, 'http://127.0.0.1:1');
  assert.equal(offlineEnv.HTTPS_PROXY, 'http://127.0.0.1:1');
  assert.equal(offlineEnv.ALL_PROXY, 'http://127.0.0.1:1');
  assert.equal(offlineEnv.NO_PROXY, '');
  assert.equal(offlineEnv.npm_config_offline, 'true');

  const composeEnv = buildComposeEnv(env, '1.8.0');
  assert.equal(composeEnv.BASE_IMAGE_TAG, '1.8.0');
  assert.ok(composeEnv.GATEWAY_JWT_SECRET.length >= 64);
  assert.ok(composeEnv.GATEWAY_INTERNAL_SECRET.length >= 64);
  assert.ok(composeEnv.GATEWAY_BOOTSTRAP_ADMIN_PASSWORD.length >= 16);
});

// case: S-467.3
test('runRing0Gate executes full lifecycle with fixed apply flags, auth checks, offline probe, compose secrets, and rollback SLA', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-ring0-full-'));
  try {
    const baseCompose = join(dir, 'docker-compose.backend.yml');
    writeFileSync(baseCompose, 'services: {}\n');
    const calls = [];
    let currentVersion = '1.7.0';
    let clock = 1000;
    let capturedComposePassword = null;

    const report = await runRing0Gate({
      mode: 'full',
      channel: 'stable',
      targetVersion: '1.8.0',
      previousVersion: '1.7.0',
      candidateSourceUrl: 'https://candidate.example/releases',
      installScript: 'tools/kb-create/install.sh',
      baseComposeFile: baseCompose,
      composeYaml: makePinnedCompose(),
      useNetworkNamespace: false,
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
          // Exact flags: no --no-open, no conflicting --platform-channel!
          assert.deepEqual(args, ['apply', '--platform-version', '1.7.0']);
          currentVersion = '1.7.0';
        }
        if (step === 'first_login') {
          assert.deepEqual(args, ['auth', 'status', '--json']);
          return { exitCode: 0, stdout: JSON.stringify({ authenticated: true }), stderr: '' };
        }
        if (step === 'update_from_previous' || step === 'update_again') {
          const cfg = JSON.parse(readFileSync(join(opts.env.HOME, '.config', 'kb-create', 'candidate-source.json'), 'utf8'));
          assert.equal(cfg.binarySource, 'https://candidate.example/releases');
          assert.equal(cfg.targetVersion, '1.8.0');
          currentVersion = '1.8.0';
        }
        if (step === 'offline_rollback_probe') {
          return { exitCode: 1, stdout: '', stderr: 'ECONNREFUSED' };
        }
        if (step === 'offline_rollback') {
          assert.equal(opts.env.HTTP_PROXY, 'http://127.0.0.1:1');
          assert.deepEqual(args, ['rollback', '--yes', '--json']);
          currentVersion = '1.7.0';
          clock += 2400;
          return { exitCode: 0, stdout: '{"ok":true}', stderr: '' };
        }
        if (step.startsWith('compose_') && step !== 'compose_validate_pinned') {
          assert.equal(opts.env.BASE_IMAGE_TAG, '1.8.0');
          assert.ok(opts.env.GATEWAY_JWT_SECRET);
          assert.ok(opts.env.GATEWAY_INTERNAL_SECRET);
          assert.ok(opts.env.GATEWAY_BOOTSTRAP_ADMIN_PASSWORD);
          capturedComposePassword = opts.env.GATEWAY_BOOTSTRAP_ADMIN_PASSWORD;
        }
        clock += 50;
        if (args[0] === 'status' && args[1] === '--json') {
          return { exitCode: 0, stdout: JSON.stringify({ installedVersion: currentVersion }), stderr: '' };
        }
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
      checkFirstLoginAuth: async ({ adminPassword }) => {
        assert.equal(adminPassword, capturedComposePassword);
        return { ok: true, authenticated: true, status: 200 };
      },
    });

    assert.equal(report.schema, RING0_SCHEMA);
    assert.equal(report.status, 'passed');
    assert.equal(report.passed, true);
    assert.equal(report.rollbackWithinSla, true);
    assert.equal(report.rollbackElapsedMs, 2400);
    assert.equal(report.rollbackSlaMs, ROLLBACK_SLA_MS);
    assert.deepEqual(report.steps.map((s) => s.step), [...REQUIRED_CLI_STEPS, ...COMPOSE_STEPS]);
    // Secret password must NEVER be leaked into report JSON!
    assert.ok(!JSON.stringify(report).includes(capturedComposePassword));

    const linkCall = calls.find((c) => c.step === 'local_link');
    assert.ok(linkCall.args.includes('--external'));
    const updateCall = calls.find((c) => c.step === 'update_from_previous');
    assert.deepEqual(updateCall.args, ['update']);
    const authStep = report.steps.find((s) => s.step === 'compose_first_login_auth');
    assert.equal(authStep.status, 'passed');
    assert.equal(authStep.httpStatus, 200);
    assert.equal(authStep.authenticated, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// case: S-467.3
test('runRing0Gate fails when auth returns authenticated:false, offline probe succeeds, version mismatches, or rollback breaches SLA', async () => {
  // 1. `kb auth status --json` exits 0 with authenticated:false -> MUST fail!
  const unauthReport = await runRing0Gate({
    mode: 'cli',
    channel: 'stable',
    targetVersion: '1.8.0',
    previousVersion: '1.7.0',
    useNetworkNamespace: false,
    runCommand: async (step, _cmd, args) => {
      if (step === 'first_login') return { exitCode: 0, stdout: '{"authenticated":false}', stderr: '' };
      if (args[0] === 'status') return { exitCode: 0, stdout: '{"installedVersion":"1.7.0"}', stderr: '' };
      return { exitCode: 0, stdout: 'ok', stderr: '' };
    },
  });
  assert.equal(unauthReport.passed, false);
  assert.equal(unauthReport.failedStep, 'first_login');
  assert.match(unauthReport.error, /RING0_AUTH_FAILED/);

  // 2. Outbound probe succeeds inside offline context -> MUST fail!
  let version = '1.7.0';
  const leakyOffline = await runRing0Gate({
    mode: 'cli',
    channel: 'stable',
    targetVersion: '1.8.0',
    previousVersion: '1.7.0',
    useNetworkNamespace: false,
    runCommand: async (step, _cmd, args) => {
      if (step === 'first_login') return { exitCode: 0, stdout: '{"authenticated":true}', stderr: '' };
      if (step === 'update_from_previous') version = '1.8.0';
      if (step === 'offline_rollback_probe') return { exitCode: 0, stdout: 'reached internet!', stderr: '' };
      if (args[0] === 'status') return { exitCode: 0, stdout: JSON.stringify({ installedVersion: version }), stderr: '' };
      return { exitCode: 0, stdout: 'ok', stderr: '' };
    },
  });
  assert.equal(leakyOffline.passed, false);
  assert.equal(leakyOffline.failedStep, 'offline_rollback_probe');
  assert.match(leakyOffline.error, /RING0_OFFLINE_NOT_ISOLATED/);

  // 3. Slow rollback SLA breach
  let clock = 0;
  version = '1.7.0';
  const slowReport = await runRing0Gate({
    mode: 'cli',
    channel: 'stable',
    targetVersion: '1.8.0',
    previousVersion: '1.7.0',
    useNetworkNamespace: false,
    now: () => clock,
    runCommand: async (step, _cmd, args) => {
      if (step === 'first_login') return { exitCode: 0, stdout: '{"authenticated":true}', stderr: '' };
      if (step === 'update_from_previous') version = '1.8.0';
      if (step === 'offline_rollback_probe') return { exitCode: 1, stdout: '', stderr: 'blocked' };
      if (step === 'offline_rollback') {
        version = '1.7.0';
        clock += 10_500;
        return { exitCode: 0, stdout: '{}', stderr: '' };
      }
      clock += 10;
      if (args[0] === 'status') return { exitCode: 0, stdout: JSON.stringify({ installedVersion: version }), stderr: '' };
      return { exitCode: 0, stdout: 'ok', stderr: '' };
    },
  });
  assert.equal(slowReport.passed, false);
  assert.equal(slowReport.failedStep, 'offline_rollback');
  assert.match(slowReport.error, /RING0_ROLLBACK_SLA_EXCEEDED/);
});

// case: S-467.3
test('runRing0Gate always runs teardown after failed Compose boot and fails verdict when teardown fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-ring0-compose-'));
  try {
    const baseCompose = join(dir, 'docker-compose.backend.yml');
    writeFileSync(baseCompose, 'services: {}\n');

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
      checkFirstLoginAuth: async () => ({ ok: true, authenticated: true, status: 200 }),
    });
    assert.equal(teardownFailReport.passed, false);
    assert.equal(teardownFailReport.failedStep, 'compose_teardown');
    assert.match(teardownFailReport.error, /network stuck/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// case: S-467.3
test('real subprocess invocation resolves relative install.sh and passes authentic offline probe', () => {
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
  apply)
    [ "$2" = "--platform-version" ] || exit 5
    [ "$4" = "" ] || exit 6
    echo "1.7.0" > "${stateFile}"
    ;;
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
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  echo '{"authenticated":true}'
  exit 0
fi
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
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    assert.deepEqual(report.scrubbedEnvKeys, ['KB_CREATE_CHANNEL']);
    for (const stepName of [
      'install',
      'apply_previous',
      'verify_previous_version',
      'first_login',
      'marketplace_install',
      'local_link',
      'update_from_previous',
      'verify_target_version',
    ]) {
      const step = report.steps.find((s) => s.step === stepName);
      assert.equal(step?.status, 'passed', `expected ${stepName} to pass, got ${JSON.stringify(step)}`);
    }
    if (res.status === 0) {
      // Isolated host (e.g. Linux CI with `unshare -rn` or no outbound egress): full gate passes.
      assert.equal(report.status, 'passed');
      assert.equal(report.passed, true);
      assert.equal(report.rollbackWithinSla, true);
    } else {
      // Live-network host without `unshare -rn`: probe MUST fail closed rather than faking offline isolation!
      assert.equal(report.status, 'failed');
      assert.equal(report.passed, false);
      assert.equal(report.failedStep, 'offline_rollback_probe');
      assert.match(report.error, /RING0_OFFLINE_NOT_ISOLATED/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// case: S-467.3
test('dry-run CLI reports dry-run with passed:false and workflow exposes candidate_source_url', () => {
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  assert.match(workflowRaw, /candidate_source_url:/);
  assert.match(workflowRaw, /Validate mode-specific required inputs/);
  assert.match(workflowRaw, /--base-compose-file infra\/docker-compose\.backend\.yml/);
  assert.doesNotMatch(workflowRaw, /secrets\.(?!GITHUB_TOKEN\b)[A-Z0-9_]+/);
});
