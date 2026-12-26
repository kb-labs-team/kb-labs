import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const scriptPath = fileURLToPath(new URL('./smoke-test-platform-image.sh', import.meta.url));

function runWithFakeDocker(imageName, fakeBehavior, extraEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kb-smoke-test-'));
  try {
    const dockerPath = join(dir, 'docker');
    const callsPath = join(dir, 'calls.jsonl');
    const statePath = join(dir, 'exec-count.txt');
    writeFileSync(callsPath, '', 'utf8');
    writeFileSync(statePath, '0', 'utf8');

    writeFileSync(
      dockerPath,
      `#!/usr/bin/env bash
set -euo pipefail
node -e 'require("node:fs").appendFileSync(process.argv[1], JSON.stringify(process.argv.slice(2)) + "\\n")' "${callsPath}" "$@"
cmd="$1"
shift
case "$cmd" in
  run)
    if [ "\${1:-}" = "--rm" ]; then
      exit 0
    fi
    echo "fake-cid-123"
    ;;
  inspect)
    fmt="$2"
    if [ "$fmt" = "{{.State.Status}}" ]; then
      echo "${fakeBehavior.status}"
    elif [ "$fmt" = "{{.State.ExitCode}}" ]; then
      echo "${fakeBehavior.rc}"
    fi
    ;;
  logs)
    printf '%s\n' "${fakeBehavior.logs.replace(/"/g, '\\"')}"
    ;;
  exec)
    count="$(cat "${statePath}")"
    count="$((count + 1))"
    echo "$count" > "${statePath}"
    if [ "${fakeBehavior.failFirstExec ?? false}" = "true" ] && [ "$count" -eq 1 ]; then
      exit 1
    fi
    exit ${fakeBehavior.healthExit ?? 0}
    ;;
  rm)
    exit 0
    ;;
  *)
    exit 0
    ;;
esac
`,
      { encoding: 'utf8' },
    );
    chmodSync(dockerPath, 0o755);

    const res = spawnSync('bash', [scriptPath, imageName, `kb-smoke/${imageName}:verify`], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        SMOKE_TIMEOUT_SECONDS: String(fakeBehavior.timeoutSeconds ?? 2),
        ...extraEnv,
      },
    });
    const rawLines = readFileSync(callsPath, 'utf8').trim().split('\n').filter(Boolean);
    const argvCalls = rawLines.map((line) => JSON.parse(line));
    return { ...res, argvCalls };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function flagValues(argv, flag) {
  const out = [];
  for (let i = 0; i < argv.length - 1; i += 1) {
    if (argv[i] === flag) out.push(argv[i + 1]);
  }
  return out;
}

test('health-checked platform images pass required ports, probe exact endpoints, and handle delayed startup', () => {
  const statePass = runWithFakeDocker('kb-state-daemon', {
    status: 'running',
    rc: 0,
    logs: 'listening',
    failFirstExec: true,
    healthExit: 0,
    timeoutSeconds: 4,
  });
  assert.equal(statePass.status, 0, statePass.stderr);
  const stateRun = statePass.argvCalls.find((a) => a[0] === 'run' && a[1] === '-d');
  assert.ok(stateRun, 'expected docker run -d invocation');
  const stateEnvs = flagValues(stateRun, '-e');
  assert.ok(stateEnvs.includes('KB_STATE_DAEMON_PORT=7777'));
  assert.ok(stateEnvs.includes('KB_REGISTRY_PORT=5071'));
  assert.ok(stateEnvs.includes('KB_MARKETPLACE_PORT=5070'));
  assert.ok(stateEnvs.includes('GATEWAY_PROJECT_SCOPE=platform'));
  const stateExecs = statePass.argvCalls.filter((a) => a[0] === 'exec');
  assert.equal(stateExecs.length, 2, 'expected retry after first failed probe');
  assert.equal(stateExecs[0][5], 'http://127.0.0.1:7777/health');
  assert.match(stateExecs[0][4], /AbortSignal\.timeout\(3000\)/);

  const regPass = runWithFakeDocker('kb-marketplace-registry', { status: 'running', rc: 0, logs: 'listening', healthExit: 0 });
  assert.equal(regPass.status, 0, regPass.stderr);
  const regExecs = regPass.argvCalls.filter((a) => a[0] === 'exec');
  assert.equal(regExecs.length, 1);
  assert.match(regExecs[0][4], /x-internal-secret/);
  assert.equal(regExecs[0][5], 'http://127.0.0.1:5071/health');
  assert.equal(regExecs[0][6], 'smoke-test-internal-secret');

  const studioPass = runWithFakeDocker('kb-studio', { status: 'running', rc: 0, logs: 'listening', healthExit: 0 });
  assert.equal(studioPass.status, 0, studioPass.stderr);
  const studioExecUrls = studioPass.argvCalls.filter((a) => a[0] === 'exec').map((a) => a[5]);
  assert.deepEqual(studioExecUrls, ['http://127.0.0.1:3000/', 'http://127.0.0.1:3000/health']);

  const timeout = runWithFakeDocker('kb-state-daemon', { status: 'running', rc: 0, logs: 'starting', healthExit: 1, timeoutSeconds: 1 });
  assert.notEqual(timeout.status, 0);
  assert.match(timeout.stderr, /timed out/);

  const exited = runWithFakeDocker('kb-marketplace', { status: 'exited', rc: 1, logs: 'boom' });
  assert.notEqual(exited.status, 0);

  const scopeFail = runWithFakeDocker('kb-studio', { status: 'running', rc: 0, logs: 'KB_PROJECT_UNKNOWN', healthExit: 0 });
  assert.notEqual(scopeFail.status, 0);
});

test('kb-gateway enforces transport guard in bare mode and mounts :ro adapters in fixture mode', () => {
  const pass = runWithFakeDocker('kb-gateway', {
    status: 'exited',
    rc: 1,
    logs: 'Error: Gateway requires the serviceTransport adapter.',
  });
  assert.equal(pass.status, 0, pass.stderr);

  const adaptersDir = mkdtempSync(join(tmpdir(), 'kb-gw-fixture-'));
  try {
    writeFileSync(join(adaptersDir, 'gateway.override.json'), '{}', 'utf8');
    const fixturePass = runWithFakeDocker(
      'kb-gateway',
      { status: 'running', rc: 0, logs: 'listening', healthExit: 0 },
      { KB_SMOKE_ADAPTERS_DIR: adaptersDir },
    );
    assert.equal(fixturePass.status, 0, fixturePass.stderr);
    const gwRun = fixturePass.argvCalls.find((a) => a[0] === 'run' && a[1] === '-d');
    const gwMounts = flagValues(gwRun, '-v');
    assert.ok(gwMounts.includes(`${adaptersDir}/node_modules:/app/.kb/adapters/node_modules:ro`));
    assert.ok(gwMounts.includes(`${adaptersDir}/marketplace.lock:/app/.kb/marketplace.lock:ro`));
    assert.ok(gwMounts.includes(`${adaptersDir}/gateway.override.json:/app/.kb/kb.config.override.json:ro`));
    const gwExecUrls = fixturePass.argvCalls.filter((a) => a[0] === 'exec').map((a) => a[5]);
    assert.deepEqual(gwExecUrls, ['http://127.0.0.1:4000/health']);
  } finally {
    rmSync(adaptersDir, { recursive: true, force: true });
  }

  for (const bad of [
    { status: 'exited', rc: 1, logs: 'KB_PROJECT_UNKNOWN' },
    { status: 'exited', rc: 1, logs: 'ERR_MODULE_NOT_FOUND' },
    { status: 'exited', rc: 0, logs: 'Gateway requires the serviceTransport adapter.' },
    { status: 'exited', rc: 137, logs: 'Gateway requires the serviceTransport adapter.' },
    { status: 'running', rc: 0, logs: 'starting', timeoutSeconds: 1 },
  ]) {
    const res = runWithFakeDocker('kb-gateway', bad);
    assert.notEqual(res.status, 0, `expected failure for ${JSON.stringify(bad)}`);
  }
});

test('project-scoped images pass only on non-zero non-137 exit with KB_PROJECT_UNKNOWN', () => {
  for (const img of ['kb-rest-api', 'kb-mcp']) {
    const pass = runWithFakeDocker(img, {
      status: 'exited',
      rc: 1,
      logs: '[ERROR] Platform startup failed {"errorCode":"KB_PROJECT_UNKNOWN"}',
    });
    assert.equal(pass.status, 0, pass.stderr);

    for (const bad of [
      { status: 'exited', rc: 1, logs: 'Error: invalid configuration' },
      { status: 'exited', rc: 137, logs: 'KB_PROJECT_UNKNOWN' },
      { status: 'exited', rc: 0, logs: '' },
      { status: 'running', rc: 0, logs: '', timeoutSeconds: 1 },
    ]) {
      const res = runWithFakeDocker(img, bad);
      assert.notEqual(res.status, 0, `expected failure for ${img} ${JSON.stringify(bad)}`);
    }
  }
});

test('kb-workflow passes only on rc=64 with composition guard message', () => {
  const pass = runWithFakeDocker('kb-workflow', {
    status: 'exited',
    rc: 64,
    logs: 'fatal: /app/.kb/marketplace.lock is required',
  });
  assert.equal(pass.status, 0, pass.stderr);

  const wrongRc = runWithFakeDocker('kb-workflow', {
    status: 'exited',
    rc: 1,
    logs: 'fatal: /app/.kb/marketplace.lock is required',
  });
  assert.notEqual(wrongRc.status, 0);

  const wrongMsg = runWithFakeDocker('kb-workflow', {
    status: 'exited',
    rc: 64,
    logs: 'unexpected error',
  });
  assert.notEqual(wrongMsg.status, 0);
});
