import { describe, expect, it, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveGitRange } from '../../src/changelog/git-range';

const roots: string[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function makeRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'kb-changelog-range-'));
  roots.push(root);
  git(root, 'init', '-q');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'user.name', 'Test');

  const commit = (message: string) => {
    writeFileSync(join(root, `${message.replace(/[^a-z]/gi, '-')}.txt`), message);
    git(root, 'add', '.');
    git(root, 'commit', '-q', '-m', message);
  };

  commit('initial release');
  git(root, 'tag', 'v9.99.0'); // Would win under the former lexical sort.
  commit('platform release');
  git(root, 'tag', 'platform-v2.118.2');
  commit('sdk release');
  git(root, 'tag', 'sdk-v2.115.4');
  commit('next change');
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) { rmSync(root, { recursive: true, force: true }); }
});

describe('resolveGitRange', () => {
  it('uses the nearest reachable tag matching the active flow', async () => {
    const root = makeRepo();

    await expect(resolveGitRange({ cwd: root, tagGlob: 'platform-v*' }))
      .resolves.toEqual({ from: 'platform-v2.118.2', to: 'HEAD' });
  });

  it('honors an explicit boundary over automatic tag discovery', async () => {
    const root = makeRepo();

    await expect(resolveGitRange({ cwd: root, tagGlob: 'platform-v*', sinceTag: 'sdk-v2.115.4' }))
      .resolves.toEqual({ from: 'sdk-v2.115.4', to: 'HEAD' });
  });

  it('skips prerelease flow tags when selecting the previous stable tag', async () => {
    const root = makeRepo();
    const commit = (message: string) => {
      writeFileSync(join(root, `${message.replace(/[^a-z0-9]/gi, '-')}.txt`), message);
      git(root, 'add', '.');
      git(root, 'commit', '-q', '-m', message);
    };

    commit('rc 1');
    git(root, 'tag', 'platform-v2.119.0-rc.1');
    commit('canary 1');
    git(root, 'tag', 'platform-v2.119.0-canary.20261219');
    commit('after prereleases');

    await expect(resolveGitRange({ cwd: root, tagGlob: 'platform-v*' }))
      .resolves.toEqual({ from: 'platform-v2.118.2', to: 'HEAD' });
  });

  it('skips prerelease tags when tagGlob is omitted', async () => {
    const root = makeRepo();
    writeFileSync(join(root, 'pre.txt'), 'pre');
    git(root, 'add', '.');
    git(root, 'commit', '-q', '-m', 'prerelease');
    git(root, 'tag', 'platform-v2.119.0-rc.1');
    writeFileSync(join(root, 'after.txt'), 'after');
    git(root, 'add', '.');
    git(root, 'commit', '-q', '-m', 'after');

    await expect(resolveGitRange({ cwd: root }))
      .resolves.toEqual({ from: 'sdk-v2.115.4', to: 'HEAD' });
  });

  it('falls back to the initial commit when only prerelease flow tags exist', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kb-changelog-range-rc-only-'));
    roots.push(root);
    git(root, 'init', '-q');
    git(root, 'config', 'user.email', 'test@example.com');
    git(root, 'config', 'user.name', 'Test');
    writeFileSync(join(root, 'first.txt'), 'first');
    git(root, 'add', '.');
    git(root, 'commit', '-q', '-m', 'first');
    const firstCommit = git(root, 'rev-list', '--max-parents=0', 'HEAD');
    git(root, 'tag', 'platform-v1.0.0-rc.1');
    writeFileSync(join(root, 'second.txt'), 'second');
    git(root, 'add', '.');
    git(root, 'commit', '-q', '-m', 'second');

    await expect(resolveGitRange({ cwd: root, tagGlob: 'platform-v*' }))
      .resolves.toEqual({ from: `${firstCommit}^`, to: 'HEAD' });
  });
});
