import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const script = fileURLToPath(new URL('./dispatch-release-delivery.mjs', import.meta.url));
const baseArgs = [
  '--candidate-run-id', '100',
  '--candidate-id', 'platform-2.0.0-canary.1',
  '--flow', 'platform',
  '--version', '2.0.0',
  '--target', 'canary',
  '--commit', 'a'.repeat(40),
  '--expected-digest', 'b'.repeat(64),
  '--repository', 'kb-labs-team/kb-labs',
  '--timeout-ms', '30000',
];

function setupFakeBin(t, ghBody) {
  const cwd = mkdtempSync(join(tmpdir(), 'kb-dispatch-delivery-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'calls'), '');
  writeFileSync(join(cwd, 'state'), '0');
  writeFileSync(join(cwd, 'gh'), `#!/bin/sh\necho "$*" >> calls\n${ghBody}\n`, { mode: 0o700 });
  writeFileSync(join(cwd, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  return cwd;
}

test('dispatch-release-delivery matches exact displayTitle and tolerates transient 5xx while polling', t => {
  const nowIso = new Date().toISOString();
  const cwd = setupFakeBin(t, `
case "$*" in
  "workflow run "*) exit 0;;
  "run list "*)
    n=$(cat state); n=$((n + 1)); echo "$n" > state
    if [ "$n" -eq 1 ]; then echo "HTTP 502 Bad Gateway" >&2; exit 1; fi
    printf '[{"databaseId":111,"displayTitle":"release-delivery-other-canary","event":"workflow_dispatch","createdAt":"${nowIso}"},{"databaseId":222,"displayTitle":"release-delivery-platform-2.0.0-canary.1-canary","event":"workflow_dispatch","createdAt":"${nowIso}"}]\\n'
    ;;
  "run view 222 "*)
    n=$(cat state); n=$((n + 1)); echo "$n" > state
    if [ "$n" -eq 3 ]; then echo "HTTP 503 Service Unavailable" >&2; exit 1; fi
    echo '{"status":"completed","conclusion":"success"}'
    ;;
  *) exit 99;;
esac`);
  const result = spawnSync(process.execPath, [script, ...baseArgs], { cwd, encoding: 'utf8', env: { PATH: `${cwd}:/usr/bin:/bin` } });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /"deliveryRunId":"222"/);
  assert.match(readFileSync(join(cwd, 'calls'), 'utf8'), /displayTitle/);
});

test('dispatch-release-delivery fails closed when multiple runs match displayTitle', t => {
  const nowIso = new Date().toISOString();
  const cwd = setupFakeBin(t, `
case "$*" in
  "workflow run "*) exit 0;;
  "run list "*)
    printf '[{"databaseId":222,"displayTitle":"release-delivery-platform-2.0.0-canary.1-canary","event":"workflow_dispatch","createdAt":"${nowIso}"},{"databaseId":333,"displayTitle":"release-delivery-platform-2.0.0-canary.1-canary","event":"workflow_dispatch","createdAt":"${nowIso}"}]\\n'
    ;;
  *) exit 99;;
esac`);
  const result = spawnSync(process.execPath, [script, ...baseArgs], { cwd, encoding: 'utf8', env: { PATH: `${cwd}:/usr/bin:/bin` } });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Ambiguous delivery workflow dispatch/);
});
