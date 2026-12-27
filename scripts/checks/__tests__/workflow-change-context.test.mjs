import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveChangeContext } from '../../../.kb/workflows/scripts/lib/change-context.mjs';

test('resolveChangeContext uses working-tree mode when uncommitted changes exist', () => {
  const responses = new Map([
    ['diff --name-only HEAD', 'src/feature.ts\nPLAN.md\n.kb/run-artifacts/log.txt'],
    ['ls-files --others --exclude-standard', 'src/feature.test.ts\n.kb/ai-review/out.md'],
    ['merge-base HEAD origin/master', 'abc123'],
    ['diff HEAD --stat', ' src/feature.ts | 4 +++-'],
    ['diff HEAD', 'diff --git a/src/feature.ts b/src/feature.ts\n+line1\n+line2\n+line3'],
  ]);
  const runGit = (args) => responses.get(args.join(' ')) ?? '';

  const ctx = resolveChangeContext({ cwd: '/repo', baseBranch: 'master', runGit });
  assert.equal(ctx.mode, 'working-tree');
  assert.equal(ctx.mergeBase, 'abc123');
  assert.equal(ctx.kbDevkitBaseRef, 'abc123...HEAD');
  assert.deepEqual(ctx.changedFiles, ['src/feature.ts', 'src/feature.test.ts']);
  assert.match(ctx.diffStat, /src\/feature\.ts/);
  assert.equal(ctx.getDiffPatch(2).split('\n').length, 2);
});

test('resolveChangeContext uses pull-request mode when worktree is clean', () => {
  const responses = new Map([
    ['diff --name-only HEAD', ''],
    ['ls-files --others --exclude-standard', ''],
    ['merge-base HEAD origin/master', 'def456'],
    ['diff --name-only def456...HEAD', 'src/committed.ts\nsrc/committed.test.ts'],
    ['diff def456...HEAD --stat', ' src/committed.ts | 2 ++'],
    ['diff def456...HEAD', 'diff --git a/src/committed.ts b/src/committed.ts\n+ok'],
  ]);
  const runGit = (args) => responses.get(args.join(' ')) ?? '';

  const ctx = resolveChangeContext({ cwd: '/repo', baseBranch: 'master', runGit });
  assert.equal(ctx.mode, 'pull-request');
  assert.equal(ctx.mergeBase, 'def456');
  assert.equal(ctx.kbDevkitBaseRef, 'def456...HEAD');
  assert.deepEqual(ctx.changedFiles, ['src/committed.ts', 'src/committed.test.ts']);
  assert.match(ctx.diffStat, /src\/committed\.ts/);
  assert.match(ctx.getDiffPatch(), /\+ok/);
});
