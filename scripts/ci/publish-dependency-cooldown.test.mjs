import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const publisher = fileURLToPath(new URL('./publish-dependency-cooldown.sh', import.meta.url));
const botBranch = 'automation/dependency-cooldown-cleanup';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'kb-publish-cooldown-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const cwd = join(root, 'checkout');
  const remote = join(root, 'remote');
  const bin = join(root, 'bin');
  const pr = join(root, 'pr');
  const patch = join(root, 'changes.patch');
  for (const dir of [cwd, remote, bin]) mkdirSync(dir);
  const env = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, BASE_BRANCH: 'master',
    PR_FILE: pr, GH_REPO: 'example/project' };
  const exec = (command, args) => spawnSync(command, args, { cwd, env, encoding: 'utf8' });
  function git(...args) {
    const result = exec('git', args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  }
  writeFileSync(join(bin, 'gh'), `#!/bin/bash
case "$2" in
  list) if [[ -f "$PR_FILE" ]]; then printf 42; fi ;;
  view) printf '%s\\n' https://example.invalid/pull/42 ;;
  create) touch "$PR_FILE"; printf '%s\\n' https://example.invalid/pull/42 ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  git('init', '-q', '--bare', remote);
  git('init', '-q', '-b', 'master');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.com');
  git('remote', 'add', 'origin', remote);
  writeFileSync(join(cwd, 'pnpm-workspace.yaml'), 'minimumReleaseAge: 10080\n');
  writeFileSync(join(cwd, 'README.md'), 'baseline\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  git('push', '-q', 'origin', 'master');
  function prepare(file, value) {
    writeFileSync(join(cwd, file), `${value}\n`);
    writeFileSync(patch, exec('git', ['diff', '--binary', 'HEAD']).stdout);
    git('restore', file);
  }
  return { cwd, pr, git, prepare, publish: () => exec('bash', [publisher, patch]) };
}

// case: S-324.4
test('publishing opens one cleanup PR and refreshes it with fast-forward updates', (t) => {
  const { git, pr, prepare, publish } = fixture(t);
  const base = git('rev-parse', 'HEAD');
  prepare('pnpm-workspace.yaml', 'first cleanup');
  const first = publish();
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /pull\/42/);
  assert.equal(readFileSync(pr, 'utf8'), '');
  const initial = git('rev-parse', `origin/${botBranch}`);
  git('reset', '--hard', base);
  prepare('pnpm-workspace.yaml', 'updated cleanup');
  const second = publish();
  assert.equal(second.status, 0, second.stderr);
  const updated = git('rev-parse', `origin/${botBranch}`);
  assert.notEqual(updated, initial);
  git('merge-base', '--is-ancestor', initial, updated);
  assert.equal(git('rev-parse', 'origin/master'), base);
  assert.equal(git('show', `${updated}:pnpm-workspace.yaml`), 'updated cleanup');
});

// case: S-324.4
test('publisher refuses unexpected generated changes without publishing a branch', (t) => {
  const { git, prepare, publish } = fixture(t);
  prepare('README.md', 'unexpected mutation');
  const result = publish();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Unexpected generated file/);
  assert.equal(git('ls-remote', '--heads', 'origin', botBranch), '');
});
