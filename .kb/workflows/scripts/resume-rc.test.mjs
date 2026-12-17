import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const script = fileURLToPath(new URL('./dispatch-release-candidate.mjs', import.meta.url));
const candidate = 'platform-1.2.3-rc.1';
const args = ['--candidate-id', candidate, '--commit', 'a'.repeat(40), '--flow', 'platform',
  '--version', '1.2.3', '--channel', 'stable', '--repository', 'kb-labs-team/kb-labs'];
const rc = ['--rc-tag', 'platform-v1.2.3-rc.1'];
function invoke(t, extra, items = []) {
  const cwd = mkdtempSync(join(tmpdir(), 'kb-resume-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'calls'), '');
  writeFileSync(join(cwd, 'gh'), `#!/bin/sh
echo "$*" >> calls
case "$*" in
  "run view 42 "*) echo '{"status":"completed","conclusion":"success"}';;
  "api repos/kb-labs-team/kb-labs/actions/runs/42/artifacts?per_page=100") echo "$LIST";;
  *) exit 99;;
esac
`, { mode: 0o700 });
  const result = spawnSync(process.execPath, [script, ...args, ...extra], { cwd, encoding: 'utf8',
    env: { PATH: cwd, LIST: JSON.stringify({ total_count: items.length, artifacts: items }) } });
  assert.ifError(result.error);
  assert.notEqual(result.status, 0);
  return { calls: readFileSync(join(cwd, 'calls'), 'utf8'), error: result.stderr };
}

// case: S-377.10
test('resume rejects malformed or repeated IDs and non-RC requests before contacting GitHub', t => {
  for (const extra of [['--resume-run-id', '42'], ...[[], ['0'], [''], ['1e3'], ['42', '--resume-run-id', '77']]
    .map(values => [...rc, '--resume-run-id', ...values])]) {
    assert.equal(invoke(t, extra).calls, '');
  }
});

// case: S-377.10
test('resume only reads the selected run and rejects ambiguous or cross-run artifacts', t => {
  const items = ['release-candidate', 'marketplace-candidate', 'oci-candidate', 'rc-build-record', 'rc-smoke'].map((prefix, i) => ({
    name: prefix + '-' + candidate, id: i + 1, digest: 'sha256:' + 'a'.repeat(64),
    workflow_run: { id: 42 }, expired: false,
  }));
  for (const list of [[...items, { ...items[0], id: 99 }], [...items, { ...items[3], id: 88 }],
    items.map((item, i) => i === 3 ? { ...item, workflow_run: { id: 77 } } : item), items.map((item, i) => i === 3 ? { ...item, id: 1 } : item)]) {
    const { calls, error } = invoke(t, [...rc, '--resume-run-id', '42'], list);
    assert.match(calls, /^run view 42 [^\n]+\napi repos\/kb-labs-team\/kb-labs\/actions\/runs\/42\/artifacts\?per_page=100\n$/);
    assert.match(error, /Invalid (release-candidate artifact|RC build record|rc-build-record artifact)|Duplicate artifact IDs/);
  }
});

// case: S-377.10
test('approval and execution preserve the explicit source and require an unambiguous selection', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'kb-source-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'gh'), `#!/bin/sh
case "$2" in
  */branches/master) echo '{"protected":true,"commit":{"sha":"${'a'.repeat(40)}"}}';;
  */compare/*) echo '{"status":"identical","merge_base_commit":{"sha":"${'a'.repeat(40)}"}}';;
  */git/ref/tags/*) echo '{"object":{"type":"commit","sha":"${'a'.repeat(40)}"}}';;
  *) exit 99;;
esac
`, { mode: 0o700 });
  writeFileSync(join(cwd, 'node'), '#!/bin/sh\necho "$*"\n', { mode: 0o700 });
  const prepare = fileURLToPath(new URL('./prepare-rc-identity.mjs', import.meta.url));
  const run = (source, flags = []) => spawnSync(process.execPath, [prepare, ...flags], {
    cwd, encoding: 'utf8', env: { PATH: cwd, RC_VERSION: '1.2.3', RC_NUMBER: '1',
      RC_COMMIT: 'a'.repeat(40), RC_SOURCE_RUN: source },
  });
  assert.equal(JSON.parse(run('42').stdout).sourceRun, '42');
  assert.match(run('42', ['--dispatch']).stdout, /--resume-run-id 42\n$/);
  const fresh = run('new', ['--dispatch']);
  assert.equal(fresh.status, 0);
  assert.doesNotMatch(fresh.stdout, /--resume-run-id/);
  for (const source of ['', '0', '42,77', undefined]) {
    assert.notEqual(run(source, ['--dispatch']).status, 0);
  }
});
