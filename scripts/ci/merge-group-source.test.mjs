import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { buildPlan, parseNameStatus } from './resolve-e2e-zones.mjs';

// case: S-262.27
test('a two-entry merge group verifies the full range and rejects incorrect event revisions', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'kb-merge-group-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  function commit(path) {
    writeFileSync(join(cwd, path), path);
    git('add', path);
    git('commit', '-qm', path);
    return git('rev-parse', 'HEAD');
  }
  const base = commit('README.md');
  mkdirSync(join(cwd, 'tools/kb-create'), { recursive: true });
  const first = commit('tools/kb-create/main.go');
  const sha = commit('unrelated.ts');
  const helper = fileURLToPath(new URL('./affected-ci-source.mjs', import.meta.url));
  const payloadPath = join(cwd, 'event.json');
  function source(mergeGroup, range = `${base}...${sha}`, eventName = 'merge_group', pr, testedSha = sha) {
    writeFileSync(payloadPath, JSON.stringify({ merge_group: mergeGroup, pull_request: pr, number: 12 }));
    return spawnSync(process.execPath, [helper], { cwd, encoding: 'utf8', env: { ...process.env, GITHUB_EVENT_NAME: eventName,
      GITHUB_EVENT_PATH: payloadPath, GITHUB_SHA: testedSha, GITHUB_RUN_ID: '99', KB_DEVKIT_BASE_REF: range } });
  }
  const group = { base_sha: base, head_sha: sha, base_ref: 'refs/heads/master' };
  const result = source(group);
  assert.equal(result.status, 0, result.stderr);
  const recorded = JSON.parse(result.stdout);
  assert.deepEqual([recorded.base, recorded.sha, recorded.head, recorded.pr], [base, sha, sha, null]);
  const changes = parseNameStatus(git('diff', '--name-status', `${recorded.base}...${recorded.sha}`));
  assert.deepEqual(changes.map(c => c.paths[0]).sort(), ['tools/kb-create/main.go', 'unrelated.ts']);
  const plan = buildPlan(changes, ['_global', 'kb-create'].map(zone => JSON.parse(readFileSync(new URL(`../../e2e/${zone}/ci.zone.json`, import.meta.url), 'utf8'))));
  assert.ok(plan.selected.some(zone => zone.runner === 'launcher'));
  assert.notEqual(source(group, `${first}...${sha}`).status, 0, 'last entry only');
  assert.notEqual(source({ ...group, head_sha: first }).status, 0, 'wrong head');
  assert.notEqual(source({ ...group, base_sha: '' }).status, 0, 'missing base');
  const unrelated = git('commit-tree', 'HEAD^{tree}', '-m', 'unrelated history');
  assert.notEqual(source({ ...group, base_sha: unrelated }, `${unrelated}...${sha}`).status, 0, 'unrelated base');
  assert.notEqual(source(null, `${base}...${sha}`, 'pull_request', { base: { sha: base }, head: { sha: first } }).status, 0, 'PR base must still be first parent');
  const prMergeSha = git('commit-tree', 'HEAD^{tree}', '-p', base, '-p', sha, '-m', 'test merge');
  git('checkout', '--quiet', '--detach', prMergeSha);
  assert.notEqual(source(group).status, 0, 'checkout differs from the event SHA');
  const pr = { base: { sha: base }, head: { sha } };
  const pullRequest = source(null, `${base}...${prMergeSha}`, 'pull_request', pr, prMergeSha);
  assert.equal(pullRequest.status, 0, pullRequest.stderr);
  assert.deepEqual(JSON.parse(pullRequest.stdout), {
    sha: prMergeSha, base, head: sha, run: '99', pr: '12', event: 'pull_request',
  });
});
