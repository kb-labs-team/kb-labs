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
  "api repos/kb-labs-team/kb-labs/actions/runs/42/artifacts?per_page=100&page=1") echo "$LIST";;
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
    assert.match(calls, /^run view 42 [^\n]+\napi repos\/kb-labs-team\/kb-labs\/actions\/runs\/42\/artifacts\?per_page=100&page=1\n$/);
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

// case: S-377.10
test('resume and prepare-rc-stage paginate artifact listings beyond 100 entries', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'kb-rc-page-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const fillers = Array.from({ length: 100 }, (_, i) => ({
    name: `filler-${i}`, id: 1000 + i, digest: 'sha256:' + 'b'.repeat(64),
    workflow_run: { id: 42 }, expired: false,
  }));
  const rcItems = ['release-candidate', 'marketplace-candidate', 'oci-candidate', 'rc-build-record', 'rc-smoke'].map((prefix, i) => ({
    name: prefix + '-' + candidate, id: i + 1, digest: 'sha256:' + 'a'.repeat(64),
    workflow_run: { id: 42 }, expired: false,
  }));
  writeFileSync(join(cwd, 'page1.json'), JSON.stringify({ total_count: 105, artifacts: fillers }));
  writeFileSync(join(cwd, 'page2.json'), JSON.stringify({ total_count: 105, artifacts: rcItems }));
  writeFileSync(join(cwd, 'calls'), '');
  writeFileSync(join(cwd, 'gh'), `#!/bin/sh
echo "$*" >> calls
case "$*" in
  "run view 42 "*) echo '{"status":"completed","conclusion":"success"}';;
  "api repos/kb-labs-team/kb-labs/actions/runs/42/artifacts?per_page=100&page=1") /bin/cat page1.json;;
  "api repos/kb-labs-team/kb-labs/actions/runs/42/artifacts?per_page=100&page=2") /bin/cat page2.json;;
  "api repos/kb-labs-team/kb-labs/actions/artifacts/4/zip") exit 42;;
  *) exit 99;;
esac
`, { mode: 0o700 });

  const dispatchResult = spawnSync(process.execPath, [script, ...args, ...rc, '--resume-run-id', '42'], {
    cwd, encoding: 'utf8', env: { PATH: cwd },
  });
  assert.notEqual(dispatchResult.status, 0);
  // Proof it passed artifact identity collection across both pages and proceeded to fetch build record #4 on page 2.
  assert.match(readFileSync(join(cwd, 'calls'), 'utf8'),
    /artifacts\?per_page=100&page=1\n.*artifacts\?per_page=100&page=2\napi repos\/kb-labs-team\/kb-labs\/actions\/artifacts\/4\/zip\n$/);

  writeFileSync(join(cwd, 'calls'), '');
  const prepareStage = fileURLToPath(new URL('./prepare-rc-stage.mjs', import.meta.url));
  const stageResult = spawnSync(process.execPath, [prepareStage, '42', candidate, join(cwd, 'stage'), join(cwd, 'out.json')], {
    cwd, encoding: 'utf8',
    env: { PATH: cwd, GITHUB_REPOSITORY: 'kb-labs-team/kb-labs', GITHUB_REF: 'refs/heads/master',
      GITHUB_RUN_ATTEMPT: '1', GITHUB_SHA: 'e'.repeat(40) },
  });
  assert.notEqual(stageResult.status, 0);
  assert.equal(readFileSync(join(cwd, 'calls'), 'utf8'), [
    'api repos/kb-labs-team/kb-labs/actions/runs/42/artifacts?per_page=100&page=1',
    'api repos/kb-labs-team/kb-labs/actions/runs/42/artifacts?per_page=100&page=2',
    'api repos/kb-labs-team/kb-labs/actions/artifacts/4/zip',
    '',
  ].join('\n'));
});
