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
  RING0_ADMIN_EMAIL,
  RING0_SCHEMA,
  ROLLBACK_SLA_MS,
  assertScrubbedEnv,
  buildCleanEnv,
  buildComposeEnv,
  buildOfflineEnv,
  parseAuthStatusEnvelope,
  runRing0Gate,
  sanitizeSourceOrigin,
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

const okOfflineProbe = JSON.stringify({
  loopbackOnly: true,
  externalReached: false,
  externalErrorCode: 'ENETUNREACH',
});

// case: S-467.3
test('sanitizeSourceOrigin strips credentials, path secrets, and query params', () => {
  assert.equal(
    sanitizeSourceOrigin('https://user:secret-pass@releases.example.com/private/path?token=abc123#frag'),
    'https://releases.example.com',
  );
  assert.equal(sanitizeSourceOrigin('not-a-url'), null);
  assert.equal(sanitizeSourceOrigin(''), null);
});

// case: S-467.3
test('buildCleanEnv scrubs KB_CREATE_*, buildOfflineEnv blocks proxies, buildComposeEnv sets admin email+password, and parseAuthStatusEnvelope requires {ok:true,data:{authenticated:true}}', () => {
  const { env, scrubbedKeys } = buildCleanEnv(
    {
      PATH: '/usr/bin:/bin',
      HOME: '/Users/real-user',
      KB_CREATE_CHANNEL: 'canary',
      kb_create_download_base_url: 'http://evil.local',
      UNRELATED_VAR: 'keep-me',
    },
    { homeDir: '/tmp/clean-home', pnpmStoreDir: '/tmp/empty-pnpm-store' },
  );
  assert.deepEqual(scrubbedKeys.sort(), ['KB_CREATE_CHANNEL', 'kb_create_download_base_url']);
  assert.doesNotThrow(() => assertScrubbedEnv(env));
  assert.throws(() => assertScrubbedEnv({ ...env, KB_CREATE_FOO: '1' }), /KB_CREATE_FOO/);

  const offlineEnv = buildOfflineEnv({ ...env, HTTPS_PROXY: 'http://real-proxy:8080', NO_PROXY: '*' });
  assert.equal(offlineEnv.HTTP_PROXY, 'http://127.0.0.1:1');
  assert.equal(offlineEnv.NO_PROXY, '');

  const composeEnv = buildComposeEnv(env, '1.8.0');
  assert.equal(composeEnv.BASE_IMAGE_TAG, '1.8.0');
  assert.equal(composeEnv.GATEWAY_BOOTSTRAP_ADMIN_EMAIL, RING0_ADMIN_EMAIL);
  assert.ok(composeEnv.GATEWAY_BOOTSTRAP_ADMIN_PASSWORD.length >= 16);

  assert.equal(parseAuthStatusEnvelope('{"authenticated":true}').authenticated, false);
  assert.equal(parseAuthStatusEnvelope('{"ok":true,"data":{"authenticated":false}}').authenticated, false);
  assert.equal(parseAuthStatusEnvelope('{"ok":true,"data":{"authenticated":true,"email":"a@b.c"}}').authenticated, true);
});

// case: S-467.3
test('runRing0Gate writes real binary-source, generates ephemeral auth compose override, verifies auth envelope, and sanitizes source URL', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-ring0-full-'));
  try {
    const baseCompose = join(dir, 'docker-compose.backend.yml');
    writeFileSync(baseCompose, 'services: {}\n');
    let currentVersion = '1.7.0';
    let clock = 1000;
    let capturedAuthOverride = null;
    let capturedComposePassword = null;

    const report = await runRing0Gate({
      mode: 'full',
      channel: 'stable',
      targetVersion: '1.8.0',
      previousVersion: '1.7.0',
      candidateId: 'platform-1.8.0-cand',
      indexDigest: `sha256:${'b'.repeat(64)}`,
      candidateSourceUrl: 'https://user:topsecret@candidate.example/secret-dir?token=leaktok',
      installScript: 'tools/kb-create/install.sh',
      baseComposeFile: baseCompose,
      composeYaml: makePinnedCompose(),
      useNetworkNamespace: false,
      baseEnv: { PATH: '/usr/bin:/bin', KB_CREATE_CHANNEL: 'canary' },
      now: () => clock,
      runCommand: async (step, _cmd, args, opts) => {
        assertScrubbedEnv(opts.env);
        if (step === 'install') assert.ok(isAbsolute(args[0]));
        if (step === 'apply_previous') {
          assert.deepEqual(args, ['apply', '--platform-version', '1.7.0']);
          currentVersion = '1.7.0';
        }
        if (step === 'first_login') {
          assert.deepEqual(args, ['auth', 'login', '--email', RING0_ADMIN_EMAIL]);
        }
        if (step === 'verify_auth_status') {
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { authenticated: true, email: RING0_ADMIN_EMAIL } }), stderr: '' };
        }
        if (step === 'update_from_previous' || step === 'update_again') {
          // Real `binary-source` file beside saved release index!
          const binarySourcePath = join(opts.env.HOME, '.local', 'share', 'kb-create', 'binary-source');
          assert.equal(readFileSync(binarySourcePath, 'utf8').trim(), 'https://user:topsecret@candidate.example/secret-dir?token=leaktok');
          assert.deepEqual(args, ['update']);
          currentVersion = '1.8.0';
        }
        if (step === 'offline_rollback_probe') {
          return { exitCode: 0, stdout: okOfflineProbe, stderr: '' };
        }
        if (step === 'offline_rollback') {
          assert.deepEqual(args, ['rollback', '--yes', '--json']);
          currentVersion = '1.7.0';
          clock += 2400;
          return { exitCode: 0, stdout: '{"ok":true}', stderr: '' };
        }
        if (step === 'compose_validate_effective_config') {
          const authFile = args.find((a) => a.endsWith('docker-compose.ring0-auth.yml'));
          assert.ok(authFile, 'ephemeral auth compose override must be passed to docker compose');
          capturedAuthOverride = readFileSync(authFile, 'utf8');
          capturedComposePassword = opts.env.GATEWAY_BOOTSTRAP_ADMIN_PASSWORD;
          assert.ok(capturedAuthOverride.includes(`GATEWAY_BOOTSTRAP_ADMIN_EMAIL=${RING0_ADMIN_EMAIL}`));
          assert.ok(capturedAuthOverride.includes(`GATEWAY_BOOTSTRAP_ADMIN_PASSWORD=${capturedComposePassword}`));
        }
        clock += 50;
        if (args[0] === 'status' && args[1] === '--json' && step.startsWith('verify_')) {
          return { exitCode: 0, stdout: JSON.stringify({ installedVersion: currentVersion }), stderr: '' };
        }
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
      checkFirstLoginAuth: async ({ adminEmail, adminPassword }) => {
        assert.equal(adminEmail, RING0_ADMIN_EMAIL);
        assert.equal(adminPassword, capturedComposePassword);
        return { ok: true, authenticated: true, status: 200 };
      },
    });

    assert.equal(report.status, 'passed');
    assert.equal(report.passed, true);
    assert.equal(report.candidateId, 'platform-1.8.0-cand');
    assert.equal(report.indexDigest, `sha256:${'b'.repeat(64)}`);
    assert.equal(report.candidateSourceOrigin, 'https://candidate.example');
    assert.equal(report.rollbackWithinSla, true);
    assert.equal(report.rollbackSlaMs, ROLLBACK_SLA_MS);
    assert.deepEqual(report.steps.map((s) => s.step), [...REQUIRED_CLI_STEPS, ...COMPOSE_STEPS]);

    // No credentials, query tokens, or bootstrap password leaked in report JSON!
    const serialized = JSON.stringify(report);
    assert.ok(!serialized.includes('topsecret'));
    assert.ok(!serialized.includes('leaktok'));
    assert.ok(!serialized.includes(capturedComposePassword));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// case: S-467.3
test('offline probe distinguishes real network isolation errors from crashes, missing unshare, or non-loopback interfaces', async () => {
  const runProbeCase = async (probeRes, useNetworkNamespace = false) => {
    let version = '1.7.0';
    return runRing0Gate({
      mode: 'cli',
      channel: 'stable',
      targetVersion: '1.8.0',
      previousVersion: '1.7.0',
      useNetworkNamespace,
      runCommand: async (step, _cmd, args) => {
        if (step === 'verify_auth_status') return { exitCode: 0, stdout: '{"ok":true,"data":{"authenticated":true}}', stderr: '' };
        if (step === 'update_from_previous') version = '1.8.0';
        if (step === 'offline_rollback_probe') return probeRes;
        if (args[0] === 'status' && step.startsWith('verify_')) return { exitCode: 0, stdout: JSON.stringify({ installedVersion: version }), stderr: '' };
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
    });
  };

  // Arbitrary crash / missing unshare exit code 127 must NOT set offlineVerified:true!
  const crash = await runProbeCase({ exitCode: 127, stdout: '', stderr: 'unshare: not found' }, true);
  assert.equal(crash.passed, false);
  assert.equal(crash.failedStep, 'offline_rollback_probe');
  assert.equal(crash.steps.find((s) => s.step === 'offline_rollback_probe').offlineVerified, false);

  // Non-loopback interface inside namespace check must fail!
  const nonLoopback = await runProbeCase(
    { exitCode: 0, stdout: JSON.stringify({ loopbackOnly: false, externalReached: false, externalErrorCode: 'ENETUNREACH' }), stderr: '' },
    true,
  );
  assert.equal(nonLoopback.passed, false);
  assert.equal(nonLoopback.failedStep, 'offline_rollback_probe');

  // External host reached must fail!
  const reachable = await runProbeCase(
    { exitCode: 0, stdout: JSON.stringify({ loopbackOnly: true, externalReached: true, externalErrorCode: null }), stderr: '' },
    false,
  );
  assert.equal(reachable.passed, false);
  assert.equal(reachable.failedStep, 'offline_rollback_probe');

  // Unexpected probe error code (e.g. ETIMEDOUT) must NOT fake offline verification!
  const timeout = await runProbeCase(
    { exitCode: 0, stdout: JSON.stringify({ loopbackOnly: true, externalReached: false, externalErrorCode: 'ETIMEDOUT' }), stderr: '' },
    false,
  );
  assert.equal(timeout.passed, false);
  assert.equal(timeout.failedStep, 'offline_rollback_probe');
});

// case: S-467.3
test('dry-run CLI sanitizes candidateSourceUrl and omits secrets', () => {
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
        '--candidate-source-url', 'https://u:pw@releases.kblabs.ru/tok/path?sig=secret',
        '--compose-file', composePath,
        '--report', reportPath,
        '--dry-run',
      ],
      { env: { ...process.env, KB_CREATE_CHANNEL: 'canary' } },
    );
    const raw = readFileSync(reportPath, 'utf8');
    const report = JSON.parse(raw);
    assert.equal(report.schema, RING0_SCHEMA);
    assert.equal(report.status, 'dry-run');
    assert.equal(report.passed, false);
    assert.equal(report.candidateSourceOrigin, 'https://releases.kblabs.ru');
    assert.ok(!raw.includes('pw'));
    assert.ok(!raw.includes('sig=secret'));
    assert.ok(!raw.includes('tok/path'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  assert.match(workflowRaw, /--candidate-id/);
  assert.match(workflowRaw, /--index-digest/);
  assert.match(workflowRaw, /candidate_source_url:/);
});
