import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, test } from 'node:test';
import { isDocsPlanDraftDiff } from './draft-pr-route.mjs';

const fixtures = new Set();

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function write(repo, path, value) {
  const file = join(repo, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, value);
}

function fixture(initialFiles = {}) {
  const repo = mkdtempSync(join(tmpdir(), 'kb-doc-draft-route-'));
  fixtures.add(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'CI test');
  git(repo, 'config', 'user.email', 'ci@example.invalid');
  git(repo, 'config', 'core.filemode', 'true');
  write(repo, 'base.txt', 'base');
  for (const [path, content] of Object.entries(initialFiles)) write(repo, path, content);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'branch', 'feature');
  git(repo, 'checkout', '-q', 'feature');
  return repo;
}

function merge(repo) {
  git(repo, 'add', '-A');
  git(repo, 'commit', '--allow-empty', '-qm', 'PR head');
  const headSha = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-q', 'main');
  git(repo, 'merge', '--no-ff', '--no-edit', 'feature');
  return { sha: git(repo, 'rev-parse', 'HEAD'), headSha };
}

function classify(repo, options = {}) {
  const { sha, headSha } = merge(repo);
  return isDocsPlanDraftDiff({
    cwd: repo,
    eventName: options.eventName ?? 'pull_request',
    sha,
    prHeadSha: options.prHeadSha ?? headSha,
    forceCodeCi: options.forceCodeCi ?? false,
  });
}

afterEach(() => {
  for (const path of fixtures) rmSync(path, { recursive: true, force: true });
  fixtures.clear();
});

// case: S-325.1
test('ordinary PRs containing only regular direct-child plan Markdown use the draft route', () => {
  const add = fixture();
  write(add, 'docs/plans/agents/new draft.md', 'draft');
  assert.equal(classify(add), true);

  const edit = fixture({ 'docs/plans/agents/existing.md': 'before' });
  write(edit, 'docs/plans/agents/existing.md', 'after');
  assert.equal(classify(edit), true);

  const remove = fixture({ 'docs/plans/agents/remove.md': 'draft' });
  rmSync(join(remove, 'docs/plans/agents/remove.md'));
  assert.equal(classify(remove), true);

  const renameInside = fixture({ 'docs/plans/agents/old.md': 'draft' });
  git(renameInside, 'mv', 'docs/plans/agents/old.md', 'docs/plans/agents/new.md');
  assert.equal(classify(renameInside), true);
});

// case: S-325.1
test('draft routing fails closed for mixed paths, boundary moves, and non-regular files', () => {
  const mixed = fixture();
  write(mixed, 'docs/plans/agents/draft.md', 'draft');
  write(mixed, 'src/change.ts', 'code');
  assert.equal(classify(mixed), false);

  const renameOutside = fixture({ 'docs/plans/agents/old.md': 'draft' });
  git(renameOutside, 'mv', 'docs/plans/agents/old.md', 'docs/plans/old.md');
  assert.equal(classify(renameOutside), false);

  for (const path of ['docs/plans/agents/nested/draft.md', 'docs/plans/agents/draft.mdx']) {
    const repo = fixture();
    write(repo, path, 'draft');
    assert.equal(classify(repo), false, `${path} is outside the direct-child Markdown allowlist`);
  }

  const executable = fixture();
  write(executable, 'docs/plans/agents/executable.md', 'draft');
  chmodSync(join(executable, 'docs/plans/agents/executable.md'), 0o755);
  assert.equal(classify(executable), false);

  const symlink = fixture();
  mkdirSync(join(symlink, 'docs/plans/agents'), { recursive: true });
  symlinkSync('../../../outside.md', join(symlink, 'docs/plans/agents/link.md'));
  assert.equal(classify(symlink), false);
});

// case: S-325.1
test('draft routing fails closed for empty or unverified diff provenance and forced CI', () => {
  const empty = fixture();
  assert.equal(classify(empty), false, 'an empty diff does not qualify as a draft-only change');

  const forcedFullCi = fixture();
  write(forcedFullCi, 'docs/plans/agents/draft.md', 'draft');
  assert.equal(classify(forcedFullCi, { forceCodeCi: true }), false);

  const candidate = fixture();
  write(candidate, 'docs/plans/agents/draft.md', 'draft');
  assert.equal(classify(candidate, { forceCodeCi: true }), false, 'candidate requests must use ordinary CI');

  const mergeGroup = fixture();
  write(mergeGroup, 'docs/plans/agents/draft.md', 'draft');
  assert.equal(classify(mergeGroup, { eventName: 'merge_group' }), false);

  const wrongHead = fixture();
  write(wrongHead, 'docs/plans/agents/draft.md', 'draft');
  assert.equal(classify(wrongHead, { prHeadSha: '0'.repeat(40) }), false);
});
