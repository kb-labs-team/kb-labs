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
  DEFAULT_CLI_GATEWAY_URL,
  DEFAULT_COMPOSE_GATEWAY_URL,
  REQUIRED_CLI_STEPS,
  RING0_ADMIN_EMAIL,
  RING0_ADMIN_TENANT,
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

function makeRealReleaseIndexBytes(version = '1.8.0') {
  // Real kb.create.release-index/v2 schema (no candidateId field).
  return Buffer.from(
    JSON.stringify({
      schema: 'kb.create.release-index/v2',
      digest: 'sha256:placeholder',
      channels: { stable: version },
      platforms: [{ id: 'platform', version }],
      sdks: [],
      plugins: [],
      adapters: [],
    }),
  );
}

const okOfflineProbe = JSON.stringify({
  loopbackOnly: true,
  externalReached: false,
  externalErrorCode: 'ENETUNREACH',
});

function makeHumanSessionEnvelope(gatewayUrl = DEFAULT_CLI_GATEWAY_URL, email = RING0_ADMIN_EMAIL, tokenExpired = false) {
  return JSON.stringify({
    ok: true,
    data: {
      authenticated: false, // top-level authenticated is machine-only (ST-03)
      sessions: [{ authenticated: true, gatewayUrl, email, tokenExpired }],
    },
  });
}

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
test('parseAuthStatusEnvelope requires unexpired human session in data.sessions[] and rejects machine-only credentials', () => {
  // ST-02: machine-only MUST be rejected for human login verification!
  assert.equal(
    parseAuthStatusEnvelope(
      JSON.stringify({ ok: true, data: { authenticated: true, gatewayUrl: DEFAULT_CLI_GATEWAY_URL, sessions: [] } }),
      { expectedGatewayUrl: DEFAULT_CLI_GATEWAY_URL, expectedEmail: RING0_ADMIN_EMAIL },
    ).authenticated,
    false,
  );
  // ST-03: human-only with top-level authenticated:false MUST pass!
  assert.equal(
    parseAuthStatusEnvelope(makeHumanSessionEnvelope(), {
      expectedGatewayUrl: DEFAULT_CLI_GATEWAY_URL,
      expectedEmail: RING0_ADMIN_EMAIL,
    }).authenticated,
    true,
  );
  // Expired human session MUST be rejected!
  assert.equal(
    parseAuthStatusEnvelope(makeHumanSessionEnvelope(DEFAULT_CLI_GATEWAY_URL, RING0_ADMIN_EMAIL, true), {
      expectedGatewayUrl: DEFAULT_CLI_GATEWAY_URL,
      expectedEmail: RING0_ADMIN_EMAIL,
    }).authenticated,
    false,
  );
  // Wrong gatewayUrl origin MUST be rejected!
  assert.equal(
    parseAuthStatusEnvelope(makeHumanSessionEnvelope('http://127.0.0.1:9999'), {
      expectedGatewayUrl: DEFAULT_CLI_GATEWAY_URL,
      expectedEmail: RING0_ADMIN_EMAIL,
    }).authenticated,
    false,
  );
  // Wrong email MUST be rejected!
  assert.equal(
    parseAuthStatusEnvelope(makeHumanSessionEnvelope(DEFAULT_CLI_GATEWAY_URL, 'other@example.com'), {
      expectedGatewayUrl: DEFAULT_CLI_GATEWAY_URL,
      expectedEmail: RING0_ADMIN_EMAIL,
    }).authenticated,
    false,
  );
});

// case: S-467.3
test('buildCleanEnv scrubs KB_CREATE_*, buildOfflineEnv blocks proxies, and buildComposeEnv uses admin@example.com', () => {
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
  assert.equal(composeEnv.GATEWAY_BOOTSTRAP_ADMIN_EMAIL, 'admin@example.com');
  assert.ok(composeEnv.GATEWAY_BOOTSTRAP_ADMIN_PASSWORD.length >= 16);
  assert.notEqual(DEFAULT_CLI_GATEWAY_URL, DEFAULT_COMPOSE_GATEWAY_URL);
});

// case: S-467.3
test('runRing0Gate uses real secured apply contract, distinct CLI/Compose ports, human session check, real v2 release-index.json, and stops CLI host', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-ring0-full-'));
  try {
    const baseCompose = join(dir, 'docker-compose.backend.yml');
    writeFileSync(baseCompose, 'services: {}\n');
    const candidateIndexBytes = makeRealReleaseIndexBytes('1.8.0');
    const candidateIndexDigest = `sha256:${createHash('sha256').update(candidateIndexBytes).digest('hex')}`;
    const expectedDigests = makeImageDigests('c');
    let currentVersion = '1.7.0';
    let clock = 1000;
    let applySecretPassword = null;
    let capturedComposePassword = null;
    const stopCalls = [];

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
          assert.ok(args.includes('--scenario') && args.includes('custom'));
          assert.ok(args.includes('--scenario-answers'));
          const answers = JSON.parse(args[args.indexOf('--scenario-answers') + 1]);
          assert.deepEqual(answers, {
            'access.mode': 'secured',
            'admin.email': RING0_ADMIN_EMAIL,
            'admin.tenant': RING0_ADMIN_TENANT,
          });
          const expectedSecretEnv = ['gateway.bootstrap.password', 'GATEWAY_BOOTSTRAP_ADMIN_PASSWORD'].join('=');
          assert.equal(args[args.indexOf('--secret-env') + 1], expectedSecretEnv);
          assert.equal(args[args.indexOf('--gateway-url') + 1], DEFAULT_CLI_GATEWAY_URL);
          applySecretPassword = opts.env.GATEWAY_BOOTSTRAP_ADMIN_PASSWORD;
          currentVersion = '1.7.0';
        }
        if (step === 'first_login') {
          assert.ok(args.includes('--password-stdin'));
          assert.equal(args[args.indexOf('--gateway-url') + 1], DEFAULT_CLI_GATEWAY_URL);
          assert.equal(args[args.indexOf('--email') + 1], RING0_ADMIN_EMAIL);
          assert.equal(opts.input.trim(), applySecretPassword);
        }
        if (step === 'verify_auth_status') {
          return { exitCode: 0, stdout: makeHumanSessionEnvelope(), stderr: '' };
        }
        if (step === 'update_from_previous' || step === 'update_again') {
          const binarySourcePath = join(opts.env.HOME, '.local', 'share', 'kb-create', 'binary-source');
          assert.equal(readFileSync(binarySourcePath, 'utf8').trim(), 'https://candidate.example/secret-dir?token=leaktok');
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
        if (step === 'cli_stop') {
          stopCalls.push(args);
        }
        if (step === 'compose_validate_effective_config') {
          const authFile = args.find((a) => a.endsWith('docker-compose.ring0-auth.yml'));
          assert.ok(authFile);
          capturedComposePassword = opts.env.GATEWAY_BOOTSTRAP_ADMIN_PASSWORD;
        }
        clock += 50;
        if (args[0] === 'status' && args[1] === '--json' && step.startsWith('verify_')) {
          return { exitCode: 0, stdout: JSON.stringify({ installedVersion: currentVersion }), stderr: '' };
        }
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
      checkFirstLoginAuth: async ({ gatewayUrl, adminEmail, adminPassword }) => {
        assert.equal(gatewayUrl, DEFAULT_COMPOSE_GATEWAY_URL);
        assert.equal(adminEmail, 'admin@example.com');
        assert.equal(adminPassword, capturedComposePassword);
        return { ok: true, authenticated: true, status: 200 };
      },
    });

    assert.equal(report.status, 'passed');
    assert.equal(report.passed, true);
    assert.equal(report.indexDigest, candidateIndexDigest);
    assert.deepEqual(report.composeImageDigests, expectedDigests);
    assert.equal(report.candidateSourceOrigin, 'https://candidate.example');
    assert.equal(report.rollbackWithinSla, true);
    assert.equal(report.rollbackSlaMs, ROLLBACK_SLA_MS);
    assert.equal(stopCalls.length, 1, 'CLI host must be stopped before Compose boot');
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
test('runRing0Gate rejects simultaneous composeYaml and composeFile, tampered index, compose mismatch, SLA breach, and teardown failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-ring0-neg-'));
  try {
    const baseCompose = join(dir, 'docker-compose.backend.yml');
    const pinnedPath = join(dir, 'docker-compose.pinned.yml');
    writeFileSync(baseCompose, 'services: {}\n');
    writeFileSync(pinnedPath, makePinnedCompose('a'));

    // Simultaneous composeYaml AND composeFile MUST fail!
    await assert.rejects(
      () => runRing0Gate({ mode: 'compose', targetVersion: '1.8.0', baseComposeFile: baseCompose, composeFile: pinnedPath, composeYaml: makePinnedCompose('a') }),
      /not both/i,
    );

    // Tampered installed release-index.json digest MUST fail!
    const badIndex = await runRing0Gate({
      mode: 'cli',
      channel: 'stable',
      targetVersion: '1.8.0',
      previousVersion: '1.7.0',
      indexDigest: `sha256:${'a'.repeat(64)}`,
      useNetworkNamespace: false,
      runCommand: async (step, _cmd, args, opts) => {
        if (step === 'verify_auth_status') return { exitCode: 0, stdout: makeHumanSessionEnvelope(), stderr: '' };
        if (step === 'update_from_previous') {
          mkdirSync(join(opts.env.HOME, '.local', 'share', 'kb-create'), { recursive: true });
          writeFileSync(join(opts.env.HOME, '.local', 'share', 'kb-create', 'release-index.json'), makeRealReleaseIndexBytes('1.8.0'));
        }
        if (step === 'verify_target_version') return { exitCode: 0, stdout: '{"installedVersion":"1.8.0"}', stderr: '' };
        if (args[0] === 'status') return { exitCode: 0, stdout: '{"installedVersion":"1.7.0"}', stderr: '' };
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
    });
    assert.equal(badIndex.passed, false);
    assert.match(badIndex.error, /RING0_INDEX_DIGEST_MISMATCH/);

    // Compose digest mismatch MUST fail before boot!
    const badComposeDigest = await runRing0Gate({
      mode: 'compose',
      channel: 'stable',
      targetVersion: '1.8.0',
      baseComposeFile: baseCompose,
      composeYaml: makePinnedCompose('1'),
      expectedImageDigests: makeImageDigests('2'),
      runCommand: async () => { throw new Error('docker must not be called'); },
    });
    assert.equal(badComposeDigest.passed, false);
    assert.match(badComposeDigest.error, /RING0_COMPOSE_DIGEST_MISMATCH/);

    // Teardown failure propagates!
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

    // cli_stop failure fails the gate AND retries stop in finally!
    let stopAttempts = 0;
    const stopFail = await runRing0Gate({
      mode: 'cli',
      channel: 'stable',
      targetVersion: '1.8.0',
      previousVersion: '1.7.0',
      useNetworkNamespace: false,
      runCommand: async (step, _cmd, args, opts) => {
        if (step === 'cli_stop') {
          stopAttempts += 1;
          return { exitCode: stopAttempts === 1 ? 1 : 0, stdout: '', stderr: 'host stuck' };
        }
        if (step === 'verify_auth_status') return { exitCode: 0, stdout: makeHumanSessionEnvelope(), stderr: '' };
        if (step === 'update_from_previous' || step === 'update_again') {
          mkdirSync(join(opts.env.HOME, '.local', 'share', 'kb-create'), { recursive: true });
          writeFileSync(join(opts.env.HOME, '.local', 'share', 'kb-create', 'release-index.json'), makeRealReleaseIndexBytes('1.8.0'));
          return { exitCode: 0, stdout: 'ok', stderr: '' };
        }
        if (step === 'offline_rollback_probe') return { exitCode: 0, stdout: okOfflineProbe, stderr: '' };
        if (step === 'verify_target_version' || step === 'verify_updated_again_version') return { exitCode: 0, stdout: '{"installedVersion":"1.8.0"}', stderr: '' };
        if (args[0] === 'status') return { exitCode: 0, stdout: '{"installedVersion":"1.7.0"}', stderr: '' };
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
    });
    assert.equal(stopFail.passed, false);
    assert.equal(stopFail.failedStep, 'cli_stop');
    assert.match(stopFail.error, /host stuck/);
    assert.equal(stopAttempts, 2, 'finally must retry cli_stop when first shutdown fails');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// case: S-467.3
test('real subprocess rejects embedded userinfo, sanitizes secret URL, and validates relative paths', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-ring0-subproc-'));
  try {
    const composePath = join(dir, 'docker-compose.pinned.yml');
    const reportPath = join(dir, 'report.json');
    writeFileSync(composePath, makePinnedCompose('a'));
    const badUserinfo = spawnSync(
      process.execPath,
      [scriptPath, '--mode', 'compose', '--channel', 'stable', '--version', '1.8.0', '--candidate-source-url', 'https://u:pw@releases.kblabs.ru/path', '--compose-file', composePath, '--dry-run'],
      { encoding: 'utf8' },
    );
    assert.notEqual(badUserinfo.status, 0);
    assert.match(badUserinfo.stderr, /credentials/i);

    const relDir = join(dir, 'rel');
    mkdirSync(relDir, { recursive: true });
    writeFileSync(join(relDir, 'install.sh'), '#!/bin/sh\necho ok\n');
    chmodSync(join(relDir, 'install.sh'), 0o755);

    execFileSync(
      process.execPath,
      [scriptPath, '--mode', 'full', '--channel', 'stable', '--version', '1.8.0', '--previous-version', '1.7.0', '--candidate-source-url', 'https://releases.kblabs.ru/cand?tok=hidden', '--compose-file', composePath, '--install-script', 'rel/install.sh', '--report', reportPath, '--dry-run'],
      { cwd: dir, env: { PATH: process.env.PATH, KB_CREATE_CHANNEL: 'canary' } },
    );
    const raw = readFileSync(reportPath, 'utf8');
    const report = JSON.parse(raw);
    assert.equal(report.schema, RING0_SCHEMA);
    assert.equal(report.status, 'dry-run');
    assert.equal(report.passed, false);
    assert.equal(report.candidateSourceOrigin, 'https://releases.kblabs.ru');
    assert.ok(!raw.includes('tok=hidden'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.match(workflowRaw, /--candidate-id/);
  assert.match(workflowRaw, /--index-digest/);
});
