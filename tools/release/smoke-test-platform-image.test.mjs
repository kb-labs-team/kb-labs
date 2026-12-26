import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const scriptPath = fileURLToPath(new URL('./smoke-test-platform-image.sh', import.meta.url));

function runWithFakeDocker(imageName, fakeBehavior, extraEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'kb-smoke-test-'));
  try {
    const dockerPath = join(dir, 'docker');
    writeFileSync(
      dockerPath,
      `#!/usr/bin/env bash
set -euo pipefail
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

    return spawnSync('bash', [scriptPath, imageName, `kb-smoke/${imageName}:verify`], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        SMOKE_TIMEOUT_SECONDS: '1',
        ...extraEnv,
      },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('health-checked platform images pass only when running and HTTP 200', () => {
  const pass = runWithFakeDocker('kb-state-daemon', { status: 'running', rc: 0, logs: 'listening', healthExit: 0 });
  assert.equal(pass.status, 0, pass.stderr);

  const regPass = runWithFakeDocker('kb-marketplace-registry', { status: 'running', rc: 0, logs: 'listening', healthExit: 0 });
  assert.equal(regPass.status, 0, regPass.stderr);

  const timeout = runWithFakeDocker('kb-state-daemon', { status: 'running', rc: 0, logs: 'starting', healthExit: 1 });
  assert.notEqual(timeout.status, 0);
  assert.match(timeout.stderr, /timed out/);

  const exited = runWithFakeDocker('kb-marketplace', { status: 'exited', rc: 1, logs: 'boom' });
  assert.notEqual(exited.status, 0);

  const scopeFail = runWithFakeDocker('kb-studio', { status: 'running', rc: 0, logs: 'KB_PROJECT_UNKNOWN', healthExit: 0 });
  assert.notEqual(scopeFail.status, 0);
});

test('bare kb-gateway requires serviceTransport guard and rejects scope/module/OOM failures', () => {
  const pass = runWithFakeDocker('kb-gateway', {
    status: 'exited',
    rc: 1,
    logs: 'Error: Gateway requires the serviceTransport adapter.',
  });
  assert.equal(pass.status, 0, pass.stderr);

  for (const bad of [
    { status: 'exited', rc: 1, logs: 'KB_PROJECT_UNKNOWN' },
    { status: 'exited', rc: 1, logs: 'ERR_MODULE_NOT_FOUND' },
    { status: 'exited', rc: 0, logs: 'Gateway requires the serviceTransport adapter.' },
    { status: 'exited', rc: 137, logs: 'Gateway requires the serviceTransport adapter.' },
    { status: 'running', rc: 0, logs: 'starting' },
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
      { status: 'running', rc: 0, logs: '' },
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
