import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
test('buildCleanEnv scrubs every KB_CREATE_* env var and isolates HOME and pnpm store', () => {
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
});

// case: S-467.3
test('runRing0Gate executes full CLI lifecycle and pinned Compose flow in exact order with clean env', async () => {
  const calls = [];
  const baseEnv = {
    PATH: '/usr/bin:/bin',
    KB_CREATE_CHANNEL: 'canary',
    KB_CREATE_DOWNLOAD_BASE_URL: 'https://override.example',
  };
  let clock = 1000;
  const report = await runRing0Gate({
    mode: 'full',
    channel: 'stable',
    targetVersion: '1.8.0',
    previousVersion: '1.7.0',
    composeYaml: makePinnedCompose(),
    baseEnv,
    now: () => clock,
    runCommand: async (step, cmd, args, opts) => {
      assertScrubbedEnv(opts.env);
      calls.push({ step, cmd, args, home: opts.env.HOME, pnpmStore: opts.env.PNPM_STORE_DIR });
      if (step === 'offline_rollback') {
        clock += 2400; // 2.4s < 10s SLA
        return { exitCode: 0, stdout: 'rolled back to 1.7.0', stderr: '' };
      }
      clock += 50;
      return { exitCode: 0, stdout: step === 'update_from_previous' || step === 'update_again' ? '1.8.0' : 'ok', stderr: '' };
    },
    checkHttpHealth: async (url) => ({ ok: true, status: 200, body: { status: 'ok', url } }),
  });

  assert.equal(report.schema, RING0_SCHEMA);
  assert.equal(report.status, 'passed');
  assert.equal(report.passed, true);
  assert.equal(report.failedStep, null);
  assert.equal(report.rollbackWithinSla, true);
  assert.equal(report.rollbackElapsedMs, 2400);
  assert.equal(report.rollbackSlaMs, ROLLBACK_SLA_MS);
  assert.deepEqual(report.scrubbedEnvKeys.sort(), ['KB_CREATE_CHANNEL', 'KB_CREATE_DOWNLOAD_BASE_URL']);
  assert.deepEqual(
    report.steps.map((s) => s.step),
    [...REQUIRED_CLI_STEPS, ...COMPOSE_STEPS],
  );
  // Every executed command used the same isolated HOME and empty pnpm store.
  const homes = new Set(calls.map((c) => c.home));
  const stores = new Set(calls.map((c) => c.pnpmStore));
  assert.equal(homes.size, 1);
  assert.equal(stores.size, 1);
  // Verify update_from_previous invokes bare `kb-create update` with no override flags.
  const updateCall = calls.find((c) => c.step === 'update_from_previous');
  assert.deepEqual(updateCall.args, ['update']);
});

// case: S-467.3
test('runRing0Gate fails closed when offline rollback exceeds 10s SLA', async () => {
  let clock = 0;
  const report = await runRing0Gate({
    mode: 'cli',
    channel: 'stable',
    targetVersion: '1.8.0',
    previousVersion: '1.7.0',
    now: () => clock,
    runCommand: async (step) => {
      if (step === 'offline_rollback') {
        clock += 10_500; // exceeds 10_000 ms SLA!
        return { exitCode: 0, stdout: 'rolled back slowly', stderr: '' };
      }
      clock += 10;
      return { exitCode: 0, stdout: 'ok', stderr: '' };
    },
  });

  assert.equal(report.status, 'failed');
  assert.equal(report.passed, false);
  assert.equal(report.failedStep, 'offline_rollback');
  assert.equal(report.rollbackWithinSla, false);
  assert.equal(report.rollbackElapsedMs, 10_500);
  assert.match(report.error, /RING0_ROLLBACK_SLA_EXCEEDED/);
});

// case: S-467.3
test('runRing0Gate rejects unpinned Compose before boot and still runs teardown after boot failure', async () => {
  const unpinnedReport = await runRing0Gate({
    mode: 'compose',
    channel: 'stable',
    targetVersion: '1.8.0',
    composeYaml: makePinnedCompose().replace(/@sha256:[a-f0-9]{64}/, ':latest'),
    runCommand: async () => {
      throw new Error('should not invoke docker compose on unpinned YAML');
    },
  });
  assert.equal(unpinnedReport.status, 'failed');
  assert.equal(unpinnedReport.passed, false);
  assert.equal(unpinnedReport.failedStep, 'compose_validate_pinned');

  const teardownSteps = [];
  const healthFailReport = await runRing0Gate({
    mode: 'compose',
    channel: 'stable',
    targetVersion: '1.8.0',
    composeYaml: makePinnedCompose(),
    runCommand: async (step) => {
      teardownSteps.push(step);
      return { exitCode: 0, stdout: 'ok', stderr: '' };
    },
    checkHttpHealth: async () => ({ ok: false, status: 503, body: 'starting' }),
  });
  assert.equal(healthFailReport.status, 'failed');
  assert.equal(healthFailReport.passed, false);
  assert.equal(healthFailReport.failedStep, 'compose_first_login_health');
  assert.deepEqual(teardownSteps, ['compose_boot', 'compose_teardown']);
});

// case: S-467.3
test('dry-run CLI reports status dry-run with passed: false and scrubs KB_CREATE_* env vars', () => {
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
});

// case: S-467.3
test('release-ring0-gate.yml uses pinned actions, zero new secrets, and scrubs KB_CREATE_*', () => {
  assert.match(workflowRaw, /^on:\n  workflow_dispatch:/m);
  assert.match(workflowRaw, /\n  workflow_call:\n/);
  assert.match(workflowRaw, /ring0-blackbox-gate\.mjs/);
  assert.doesNotMatch(workflowRaw, /secrets\.(?!GITHUB_TOKEN\b)[A-Z0-9_]+/);
  const usesRefs = [...workflowRaw.matchAll(/uses:\s+([^\s#]+)/g)].map((m) => m[1]);
  assert.ok(usesRefs.length >= 2);
  for (const ref of usesRefs) {
    assert.match(ref, /^[^@]+@[a-f0-9]{40}$/, `unpinned action: ${ref}`);
  }
  const runMatches = workflowRaw.matchAll(/        run: \|\n((?:          .*\n|\n)*)/g);
  for (const match of runMatches) {
    assert.doesNotMatch(match[1], /\$\{\{/, 'run script must not interpolate ${{ directly');
  }
});
