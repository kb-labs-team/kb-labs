import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
  redactSecrets,
  runRing0Gate,
  sanitizeSourceOrigin,
  validateCandidateSourceUrl,
} from './ring0-blackbox-gate.mjs';

const scriptPath = fileURLToPath(new URL('./ring0-blackbox-gate.mjs', import.meta.url));
const workflowRaw = readFileSync(
  new URL('../../.github/workflows/release-ring0-gate.yml', import.meta.url),
  'utf8',
);

function makeImageDigests(seed = 'a') {
  return Object.fromEntries(
    IMAGE_NAMES.map((name, idx) => [name, `sha256:${seed}${String(idx).padStart(63, '0')}`]),
  );
}

function makePinnedCompose(seed = 'a') {
  const digests = makeImageDigests(seed);
  return renderPinnedComposeOverride(
    Object.fromEntries(IMAGE_NAMES.map((name) => [name, `ghcr.io/kb-labs-team/${name}@${digests[name]}`])),
  );
}

const okOfflineProbe = JSON.stringify({
  loopbackOnly: true,
  externalReached: false,
  externalErrorCode: 'ENETUNREACH',
});

// case: S-467.3
test('validateCandidateSourceUrl rejects embedded credentials and bad schemes; redactSecrets strips tokens', () => {
  assert.throws(() => validateCandidateSourceUrl('https://user:pass@releases.example.com/path'), /credentials/i);
  assert.throws(() => validateCandidateSourceUrl('file:///etc/passwd'), /http/i);
  assert.throws(() => validateCandidateSourceUrl('not-a-url'), /invalid/i);
  assert.equal(validateCandidateSourceUrl('https://releases.example.com/p?t=secret/'), 'https://releases.example.com/p?t=secret');
  assert.equal(sanitizeSourceOrigin('https://releases.example.com/p?t=secret#frag'), 'https://releases.example.com');
  assert.equal(
    redactSecrets('error downloading https://releases.example.com/p?t=secret', ['https://releases.example.com/p?t=secret']),
    'error downloading [REDACTED]',
  );
});

// case: S-467.3
test('buildCleanEnv scrubs KB_CREATE_*, buildOfflineEnv blocks proxies, buildComposeEnv uses admin@example.com, and parseAuthStatusEnvelope requires ok+authenticated', () => {
  const { env, scrubbedKeys } = buildCleanEnv(
    { PATH: '/usr/bin:/bin', HOME: '/Users/real-user', KB_CREATE_CHANNEL: 'canary', kb_create_foo: 'bar' },
    { homeDir: '/tmp/clean-home', pnpmStoreDir: '/tmp/empty-pnpm-store' },
  );
  assert.deepEqual(scrubbedKeys.sort(), ['KB_CREATE_CHANNEL', 'kb_create_foo']);
  assert.doesNotThrow(() => assertScrubbedEnv(env));
  assert.throws(() => assertScrubbedEnv({ ...env, KB_CREATE_LEAK: '1' }), /KB_CREATE_LEAK/);

  const offlineEnv = buildOfflineEnv({ ...env, HTTPS_PROXY: 'http://real:8080', NO_PROXY: '*' });
  assert.equal(offlineEnv.HTTP_PROXY, 'http://127.0.0.1:1');
  assert.equal(offlineEnv.NO_PROXY, '');

  const composeEnv = buildComposeEnv(env, '1.8.0');
  assert.equal(composeEnv.BASE_IMAGE_TAG, '1.8.0');
  // Must match generate-platform-image-default.mjs (admin@example.com)!
  assert.equal(composeEnv.GATEWAY_BOOTSTRAP_ADMIN_EMAIL, 'admin@example.com');
  assert.equal(composeEnv.GATEWAY_BOOTSTRAP_ADMIN_EMAIL, RING0_ADMIN_EMAIL);
  assert.ok(composeEnv.GATEWAY_BOOTSTRAP_ADMIN_PASSWORD.length >= 16);

  assert.equal(parseAuthStatusEnvelope('{"authenticated":true}').authenticated, false);
  assert.equal(parseAuthStatusEnvelope('{"ok":true,"data":{"authenticated":false}}').authenticated, false);
  assert.equal(parseAuthStatusEnvelope('{"ok":true,"data":{"authenticated":true,"email":"admin@example.com"}}').authenticated, true);
});

// case: S-467.3
test('runRing0Gate pipes --password-stdin, verifies installed release-index.json digest from disk, binds composeImageDigests, and passes full lifecycle', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-ring0-full-'));
  try {
    const baseCompose = join(dir, 'docker-compose.backend.yml');
    writeFileSync(baseCompose, 'services: {}\n');
    const candidateIndexBytes = Buffer.from(JSON.stringify({ version: '1.8.0', candidateId: 'platform-1.8.0-cand' }));
    const candidateIndexDigest = `sha256:${createHash('sha256').update(candidateIndexBytes).digest('hex')}`;
    const expectedDigests = makeImageDigests('c');
    let currentVersion = '1.7.0';
    let clock = 1000;
    let pipedLoginPassword = null;
    let applySecretPassword = null;
    let capturedComposePassword = null;

    const report = await runRing0Gate({
      mode: 'full',
      channel: 'stable',
      targetVersion: '1.8.0',
      previousVersion: '1.7.0',
      candidateId: 'platform-1.8.0-cand',
      indexDigest: candidateIndexDigest,
      expectedImageDigests: expectedDigests,
      candidateSourceUrl: 'https://candidate.example/secret-dir?token=leaktok',
      installScript: 'tools/kb-create/install.sh',
      baseComposeFile: baseCompose,
      composeYaml: makePinnedCompose('c'),
      useNetworkNamespace: false,
      baseEnv: { PATH: '/usr/bin:/bin', KB_CREATE_CHANNEL: 'canary' },
      now: () => clock,
      runCommand: async (step, _cmd, args, opts) => {
        assertScrubbedEnv(opts.env);
        if (step === 'install') assert.ok(isAbsolute(args[0]));
        if (step === 'apply_previous') {
          assert.ok(args.includes('--platform-version') && args.includes('--secret-env'));
          applySecretPassword = opts.env.KB_RING0_ADMIN_PASSWORD;
          assert.ok(applySecretPassword.length >= 16);
          currentVersion = '1.7.0';
        }
        if (step === 'first_login') {
          assert.ok(args.includes('--password-stdin'));
          assert.ok(args.includes('admin@example.com'));
          assert.equal(args.includes(applySecretPassword), false, 'password must never appear in argv');
          pipedLoginPassword = opts.input.trim();
          assert.equal(pipedLoginPassword, applySecretPassword);
        }
        if (step === 'verify_auth_status') {
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { authenticated: true, email: 'admin@example.com' } }), stderr: '' };
        }
        if (step === 'update_from_previous' || step === 'update_again') {
          const binarySourcePath = join(opts.env.HOME, '.local', 'share', 'kb-create', 'binary-source');
          assert.equal(readFileSync(binarySourcePath, 'utf8').trim(), 'https://candidate.example/secret-dir?token=leaktok');
          // Simulate installer writing the actual verified release-index.json to disk.
          writeFileSync(join(opts.env.HOME, '.local', 'share', 'kb-create', 'release-index.json'), candidateIndexBytes);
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
          assert.ok(authFile);
          const content = readFileSync(authFile, 'utf8');
          capturedComposePassword = opts.env.GATEWAY_BOOTSTRAP_ADMIN_PASSWORD;
          assert.ok(content.includes('GATEWAY_BOOTSTRAP_ADMIN_EMAIL=admin@example.com'));
          assert.ok(content.includes(`GATEWAY_BOOTSTRAP_ADMIN_PASSWORD=${capturedComposePassword}`));
        }
        clock += 50;
        if (args[0] === 'status' && args[1] === '--json' && step.startsWith('verify_')) {
          return { exitCode: 0, stdout: JSON.stringify({ installedVersion: currentVersion }), stderr: '' };
        }
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
      checkFirstLoginAuth: async ({ adminEmail, adminPassword }) => {
        assert.equal(adminEmail, 'admin@example.com');
        assert.equal(adminPassword, capturedComposePassword);
        return { ok: true, authenticated: true, status: 200 };
      },
    });

    assert.equal(report.status, 'passed');
    assert.equal(report.passed, true);
    assert.equal(report.candidateId, 'platform-1.8.0-cand');
    assert.equal(report.indexDigest, candidateIndexDigest);
    assert.deepEqual(report.composeImageDigests, expectedDigests);
    assert.equal(report.candidateSourceOrigin, 'https://candidate.example');
    assert.equal(report.rollbackWithinSla, true);
    assert.equal(report.rollbackSlaMs, ROLLBACK_SLA_MS);
    assert.deepEqual(report.steps.map((s) => s.step), [...REQUIRED_CLI_STEPS, ...COMPOSE_STEPS]);

    const serialized = JSON.stringify(report);
    assert.ok(!serialized.includes('leaktok'));
    assert.ok(!serialized.includes(applySecretPassword));
    assert.ok(!serialized.includes(capturedComposePassword));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// case: S-467.3
test('runRing0Gate rejects tampered installed release-index.json, compose digest mismatch, rollback SLA breach, and teardown failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-ring0-neg-'));
  try {
    const baseCompose = join(dir, 'docker-compose.backend.yml');
    writeFileSync(baseCompose, 'services: {}\n');

    // 1. Tampered installed release-index.json digest MUST fail even when caller passes expected digest!
    const badIndex = await runRing0Gate({
      mode: 'cli',
      channel: 'stable',
      targetVersion: '1.8.0',
      previousVersion: '1.7.0',
      candidateId: 'cand-1',
      indexDigest: `sha256:${'a'.repeat(64)}`,
      useNetworkNamespace: false,
      runCommand: async (step, _cmd, args, opts) => {
        if (step === 'verify_auth_status') return { exitCode: 0, stdout: '{"ok":true,"data":{"authenticated":true}}', stderr: '' };
        if (step === 'update_from_previous') {
          mkdirSync(join(opts.env.HOME, '.local', 'share', 'kb-create'), { recursive: true });
          writeFileSync(join(opts.env.HOME, '.local', 'share', 'kb-create', 'release-index.json'), '{"version":"1.8.0","candidateId":"cand-1"}');
          return { exitCode: 0, stdout: 'ok', stderr: '' };
        }
        if (step === 'verify_target_version') return { exitCode: 0, stdout: '{"installedVersion":"1.8.0"}', stderr: '' };
        if (args[0] === 'status') return { exitCode: 0, stdout: '{"installedVersion":"1.7.0"}', stderr: '' };
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
    });
    assert.equal(badIndex.passed, false);
    assert.equal(badIndex.failedStep, 'verify_target_version');
    assert.match(badIndex.error, /RING0_INDEX_DIGEST_MISMATCH/);

    // 2. Compose image digest mismatch MUST fail before boot!
    const badComposeDigest = await runRing0Gate({
      mode: 'compose',
      channel: 'stable',
      targetVersion: '1.8.0',
      baseComposeFile: baseCompose,
      composeYaml: makePinnedCompose('1'),
      expectedImageDigests: makeImageDigests('2'),
      runCommand: async () => {
        throw new Error('docker must not be called when compose digests mismatch');
      },
    });
    assert.equal(badComposeDigest.passed, false);
    assert.equal(badComposeDigest.failedStep, 'compose_validate_pinned');
    assert.match(badComposeDigest.error, /RING0_COMPOSE_DIGEST_MISMATCH/);

    // 3. Rollback SLA breach MUST fail!
    const okBytes = Buffer.from('{"version":"1.8.0","candidateId":"cand-1"}');
    const okDigest = `sha256:${createHash('sha256').update(okBytes).digest('hex')}`;
    let clock = 0;
    let ver = '1.7.0';
    const slowRollback = await runRing0Gate({
      mode: 'cli',
      channel: 'stable',
      targetVersion: '1.8.0',
      previousVersion: '1.7.0',
      candidateId: 'cand-1',
      indexDigest: okDigest,
      useNetworkNamespace: false,
      now: () => clock,
      runCommand: async (step, _cmd, args, opts) => {
        if (step === 'verify_auth_status') return { exitCode: 0, stdout: '{"ok":true,"data":{"authenticated":true}}', stderr: '' };
        if (step === 'update_from_previous') {
          mkdirSync(join(opts.env.HOME, '.local', 'share', 'kb-create'), { recursive: true });
          writeFileSync(join(opts.env.HOME, '.local', 'share', 'kb-create', 'release-index.json'), okBytes);
          ver = '1.8.0';
        }
        if (step === 'offline_rollback_probe') return { exitCode: 0, stdout: okOfflineProbe, stderr: '' };
        if (step === 'offline_rollback') {
          ver = '1.7.0';
          clock += 10_500;
          return { exitCode: 0, stdout: '{}', stderr: '' };
        }
        clock += 5;
        if (args[0] === 'status' && step.startsWith('verify_')) return { exitCode: 0, stdout: JSON.stringify({ installedVersion: ver }), stderr: '' };
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
    });
    assert.equal(slowRollback.passed, false);
    assert.equal(slowRollback.failedStep, 'offline_rollback');
    assert.match(slowRollback.error, /RING0_ROLLBACK_SLA_EXCEEDED/);

    // 4. Teardown failure propagates to overall verdict!
    const teardownFail = await runRing0Gate({
      mode: 'compose',
      channel: 'stable',
      targetVersion: '1.8.0',
      baseComposeFile: baseCompose,
      composeYaml: makePinnedCompose('a'),
      runCommand: async (step) => (step === 'compose_teardown' ? { exitCode: 1, stdout: '', stderr: 'stuck net' } : { exitCode: 0, stdout: 'ok', stderr: '' }),
      checkFirstLoginAuth: async () => ({ ok: true, authenticated: true, status: 200 }),
    });
    assert.equal(teardownFail.passed, false);
    assert.equal(teardownFail.failedStep, 'compose_teardown');
    assert.match(teardownFail.error, /stuck net/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// case: S-467.3
test('offline probe rejects crash, non-loopback, reachable host, and ETIMEDOUT; subprocess redacts secret URL from errors', async () => {
  const secretUrl = 'https://candidate.example/private?token=supersecret';
  const redactionReport = await runRing0Gate({
    mode: 'cli',
    channel: 'stable',
    targetVersion: '1.8.0',
    previousVersion: '1.7.0',
    candidateSourceUrl: secretUrl,
    useNetworkNamespace: false,
    runCommand: async (step) => {
      if (step === 'install') return { exitCode: 1, stdout: '', stderr: `failed fetching ${secretUrl}` };
      return { exitCode: 0, stdout: 'ok', stderr: '' };
    },
  });
  assert.equal(redactionReport.passed, false);
  assert.ok(!JSON.stringify(redactionReport).includes('supersecret'));
  assert.ok(redactionReport.error.includes('[REDACTED]'));

  const runProbe = async (probeRes, ns = false) =>
    runRing0Gate({
      mode: 'cli',
      channel: 'stable',
      targetVersion: '1.8.0',
      previousVersion: '1.7.0',
      useNetworkNamespace: ns,
      runCommand: async (step, _cmd, args, opts) => {
        if (step === 'verify_auth_status') return { exitCode: 0, stdout: '{"ok":true,"data":{"authenticated":true}}', stderr: '' };
        if (step === 'update_from_previous') {
          mkdirSync(join(opts.env.HOME, '.local', 'share', 'kb-create'), { recursive: true });
          writeFileSync(join(opts.env.HOME, '.local', 'share', 'kb-create', 'release-index.json'), '{"version":"1.8.0"}');
          return { exitCode: 0, stdout: 'ok', stderr: '' };
        }
        if (step === 'verify_target_version') return { exitCode: 0, stdout: '{"installedVersion":"1.8.0"}', stderr: '' };
        if (step === 'offline_rollback_probe') return probeRes;
        if (args[0] === 'status') return { exitCode: 0, stdout: '{"installedVersion":"1.7.0"}', stderr: '' };
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
    });

  const crash = await runProbe({ exitCode: 127, stdout: '', stderr: 'unshare missing' }, true);
  assert.equal(crash.steps.find((s) => s.step === 'offline_rollback_probe').offlineVerified, false);

  const nonLoopback = await runProbe({ exitCode: 0, stdout: JSON.stringify({ loopbackOnly: false, externalReached: false, externalErrorCode: 'ENETUNREACH' }), stderr: '' }, true);
  assert.equal(nonLoopback.failedStep, 'offline_rollback_probe');

  const reachable = await runProbe({ exitCode: 0, stdout: JSON.stringify({ loopbackOnly: true, externalReached: true, externalErrorCode: null }), stderr: '' }, false);
  assert.equal(reachable.failedStep, 'offline_rollback_probe');

  const timeout = await runProbe({ exitCode: 0, stdout: JSON.stringify({ loopbackOnly: true, externalReached: false, externalErrorCode: 'ETIMEDOUT' }), stderr: '' }, false);
  assert.equal(timeout.failedStep, 'offline_rollback_probe');
});

// case: S-467.3
test('real subprocess invocation resolves relative install.sh and fails closed when URL has embedded userinfo', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-ring0-subproc-'));
  try {
    const composePath = join(dir, 'docker-compose.pinned.yml');
    const reportPath = join(dir, 'report.json');
    writeFileSync(composePath, makePinnedCompose('a'));
    const badUserinfo = spawnSync(
      process.execPath,
      [
        scriptPath,
        '--mode', 'compose',
        '--channel', 'stable',
        '--version', '1.8.0',
        '--candidate-source-url', 'https://u:pw@releases.kblabs.ru/path',
        '--compose-file', composePath,
        '--dry-run',
      ],
      { encoding: 'utf8' },
    );
    assert.notEqual(badUserinfo.status, 0);
    assert.match(badUserinfo.stderr, /credentials/i);

    const binDir = join(dir, 'bin');
    const relDir = join(dir, 'rel');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(relDir, { recursive: true });
    writeFileSync(join(relDir, 'install.sh'), '#!/bin/sh\necho ok\n');
    chmodSync(join(relDir, 'install.sh'), 0o755);

    execFileSync(
      process.execPath,
      [
        scriptPath,
        '--mode', 'full',
        '--channel', 'stable',
        '--version', '1.8.0',
        '--previous-version', '1.7.0',
        '--candidate-source-url', 'https://releases.kblabs.ru/cand?tok=hidden',
        '--compose-file', composePath,
        '--install-script', 'rel/install.sh',
        '--report', reportPath,
        '--dry-run',
      ],
      { cwd: dir, env: { PATH: `${binDir}:${process.env.PATH}`, KB_CREATE_CHANNEL: 'canary' } },
    );
    const raw = readFileSync(reportPath, 'utf8');
    const report = JSON.parse(raw);
    assert.equal(report.schema, RING0_SCHEMA);
    assert.equal(report.status, 'dry-run');
    assert.equal(report.passed, false);
    assert.equal(report.candidateId, null);
    assert.equal(report.indexDigest, null);
    assert.equal(report.candidateSourceOrigin, 'https://releases.kblabs.ru');
    assert.ok(!raw.includes('tok=hidden'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  assert.match(workflowRaw, /--candidate-id/);
  assert.match(workflowRaw, /--index-digest/);
  assert.match(workflowRaw, /candidate_source_url:/);
});
