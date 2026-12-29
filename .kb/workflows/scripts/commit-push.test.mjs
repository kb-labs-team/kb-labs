import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pushBranchSafe } from './commit-push.mjs';

const tempDirs = [];

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'KB Test',
      GIT_AUTHOR_EMAIL: 'test@kblabs.local',
      GIT_COMMITTER_NAME: 'KB Test',
      GIT_COMMITTER_EMAIL: 'test@kblabs.local',
    },
  }).trim();
}

function createRepoWithBareRemote() {
  const remoteDir = makeTempDir('kb-commit-push-remote-');
  const workDir = makeTempDir('kb-commit-push-work-');
  git(remoteDir, ['init', '--bare', '-b', 'main']);
  git(workDir, ['init', '-b', 'main']);
  git(workDir, ['remote', 'add', 'origin', remoteDir]);
  writeFileSync(join(workDir, 'README.md'), 'initial\n');
  git(workDir, ['add', 'README.md']);
  git(workDir, ['commit', '-m', 'chore: initial']);
  const initialSha = git(workDir, ['rev-parse', 'HEAD']);
  git(workDir, ['push', 'origin', 'HEAD:refs/heads/main']);
  return { remoteDir, workDir, initialSha };
}

function makeRunCmd(cwd) {
  return (cmd, args = [], opts = {}) => {
    try {
      const stdout = execFileSync(cmd, args, {
        cwd: opts.cwd ?? cwd,
        encoding: 'utf8',
      });
      return { status: 0, stdout, stderr: '' };
    } catch (error) {
      if (opts.allowFailure) {
        return {
          status: typeof error.status === 'number' ? error.status : 1,
          stdout: error.stdout ? String(error.stdout) : '',
          stderr: error.stderr ? String(error.stderr) : String(error.message),
        };
      }
      throw error;
    }
  };
}

after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('pushBranchSafe (S-440.5)', () => {
  // case: S-440.5
  it('initial push succeeds, and retry with same HEAD returns alreadyPublished without duplicate push', () => {
    const { remoteDir, workDir, initialSha } = createRepoWithBareRemote();
    const runCmd = makeRunCmd(workDir);

    writeFileSync(join(workDir, 'fix.txt'), 'repair\n');
    git(workDir, ['add', 'fix.txt']);
    git(workDir, ['commit', '-m', 'fix: repair ci']);
    const repairSha = git(workDir, ['rev-parse', 'HEAD']);

    const pushedCommands = [];
    const trackingRunCmd = (cmd, args = [], opts = {}) => {
      if (cmd === 'git' && args[0] === 'push') {
        pushedCommands.push(args);
      }
      return runCmd(cmd, args, opts);
    };

    const first = pushBranchSafe({
      branchName: 'main',
      expectedHead: initialSha,
      remote: 'origin',
      runCmd: trackingRunCmd,
    });
    assert.deepEqual(first, { pushed: true, alreadyPublished: false, sha: repairSha, headSha: repairSha });
    assert.equal(pushedCommands.length, 1);
    assert.ok(!pushedCommands[0].includes('--force'), 'must never pass bare --force');
    assert.equal(git(remoteDir, ['rev-parse', 'refs/heads/main']), repairSha);

    // Retry after simulated disconnect immediately after external push
    const retry = pushBranchSafe({
      branchName: 'main',
      expectedHead: initialSha,
      remote: 'origin',
      runCmd: trackingRunCmd,
    });
    assert.deepEqual(retry, { pushed: false, alreadyPublished: true, sha: repairSha, headSha: repairSha });
    assert.equal(pushedCommands.length, 1, 'idempotent retry must not push again');
  });

  // case: S-440.5
  it('throws KB_GIT_PUSH_CONFLICT and does not overwrite remote when expectedHead mismatches', () => {
    const { remoteDir, workDir, initialSha } = createRepoWithBareRemote();
    const siblingDir = makeTempDir('kb-commit-push-sibling-');
    git(siblingDir, ['clone', remoteDir, '.']);
    writeFileSync(join(siblingDir, 'concurrent.txt'), 'from-sibling\n');
    git(siblingDir, ['add', 'concurrent.txt']);
    git(siblingDir, ['commit', '-m', 'feat: concurrent remote commit']);
    const remoteAdvanceSha = git(siblingDir, ['rev-parse', 'HEAD']);
    git(siblingDir, ['push', 'origin', 'HEAD:refs/heads/main']);

    // Local repo creates a divergent commit while expecting initialSha
    writeFileSync(join(workDir, 'local.txt'), 'local-repair\n');
    git(workDir, ['add', 'local.txt']);
    git(workDir, ['commit', '-m', 'fix: divergent repair']);

    const pushedCommands = [];
    const runCmd = makeRunCmd(workDir);
    const trackingRunCmd = (cmd, args = [], opts = {}) => {
      if (cmd === 'git' && args[0] === 'push') {
        pushedCommands.push(args);
      }
      return runCmd(cmd, args, opts);
    };

    assert.throws(
      () =>
        pushBranchSafe({
          branchName: 'main',
          expectedHead: initialSha,
          remote: 'origin',
          runCmd: trackingRunCmd,
        }),
      (err) => {
        assert.equal(err.code, 'KB_GIT_PUSH_CONFLICT');
        assert.equal(err.details.branchName, 'main');
        assert.equal(err.details.expectedHead, initialSha);
        assert.equal(err.details.remoteSha, remoteAdvanceSha);
        return true;
      },
    );

    assert.equal(pushedCommands.length, 0, 'must abort before invoking git push');
    assert.equal(git(remoteDir, ['rev-parse', 'refs/heads/main']), remoteAdvanceSha);
  });

  // case: S-440.5
  it('pushes safely to a brand-new remote branch without bare --force', () => {
    const { remoteDir, workDir } = createRepoWithBareRemote();
    const runCmd = makeRunCmd(workDir);

    git(workDir, ['checkout', '-b', 'codex/new-branch']);
    writeFileSync(join(workDir, 'new.txt'), 'hello\n');
    git(workDir, ['add', 'new.txt']);
    git(workDir, ['commit', '-m', 'feat: new branch']);
    const headSha = git(workDir, ['rev-parse', 'HEAD']);

    const pushedCommands = [];
    const trackingRunCmd = (cmd, args = [], opts = {}) => {
      if (cmd === 'git' && args[0] === 'push') {
        pushedCommands.push(args);
      }
      return runCmd(cmd, args, opts);
    };

    const result = pushBranchSafe({
      branchName: 'codex/new-branch',
      remote: 'origin',
      runCmd: trackingRunCmd,
    });
    assert.deepEqual(result, { pushed: true, alreadyPublished: false, sha: headSha, headSha });
    assert.equal(pushedCommands.length, 1);
    assert.ok(!pushedCommands[0].includes('--force'), 'must never pass bare --force');
    assert.equal(git(remoteDir, ['rev-parse', 'refs/heads/codex/new-branch']), headSha);
  });

  // case: S-440.5
  it('throws on git ls-remote failure instead of treating it as a missing remote ref', () => {
    const { workDir } = createRepoWithBareRemote();
    const runCmd = makeRunCmd(workDir);
    const pushedCommands = [];

    const failingRunCmd = (cmd, args = [], opts = {}) => {
      if (cmd === 'git' && args[0] === 'ls-remote') {
        return {
          status: 128,
          stdout: '',
          stderr: 'fatal: could not read from remote repository',
        };
      }
      if (cmd === 'git' && args[0] === 'push') {
        pushedCommands.push(args);
      }
      return runCmd(cmd, args, opts);
    };

    assert.throws(
      () =>
        pushBranchSafe({
          branchName: 'main',
          remote: 'origin',
          runCmd: failingRunCmd,
        }),
      (err) => {
        assert.equal(err.code, 'KB_GIT_LS_REMOTE_FAILED');
        assert.match(err.message, /could not read from remote repository/);
        return true;
      },
    );
    assert.equal(pushedCommands.length, 0, 'must not attempt git push when ls-remote fails');
  });

  // case: S-440.5
  it('throws KB_GIT_PUSH_CONFLICT when expectedHead is supplied but remote ref is missing', () => {
    const { workDir, initialSha } = createRepoWithBareRemote();
    const runCmd = makeRunCmd(workDir);
    const pushedCommands = [];

    const trackingRunCmd = (cmd, args = [], opts = {}) => {
      if (cmd === 'git' && args[0] === 'push') {
        pushedCommands.push(args);
      }
      return runCmd(cmd, args, opts);
    };

    assert.throws(
      () =>
        pushBranchSafe({
          branchName: 'codex/deleted-branch',
          expectedHead: initialSha,
          remote: 'origin',
          runCmd: trackingRunCmd,
        }),
      (err) => {
        assert.equal(err.code, 'KB_GIT_PUSH_CONFLICT');
        assert.equal(err.details.branchName, 'codex/deleted-branch');
        assert.equal(err.details.expectedHead, initialSha);
        assert.equal(err.details.remoteSha, null);
        return true;
      },
    );
    assert.equal(pushedCommands.length, 0, 'must not push when expectedHead ref does not exist on remote');
  });

  // case: S-440.5
  it('supports cwd override and normalizes --force-with-lease race rejection to KB_GIT_PUSH_CONFLICT', () => {
    const { remoteDir, workDir, initialSha } = createRepoWithBareRemote();
    const otherDir = makeTempDir('kb-commit-push-other-');
    writeFileSync(join(workDir, 'cwd-fix.txt'), 'fix\n');
    git(workDir, ['add', 'cwd-fix.txt']);
    git(workDir, ['commit', '-m', 'fix: with cwd']);
    const headSha = git(workDir, ['rev-parse', 'HEAD']);

    const baseRun = makeRunCmd(otherDir);
    const racingRunCmd = (cmd, args = [], opts = {}) => {
      if (cmd === 'git' && args[0] === 'push') {
        return {
          status: 1,
          stdout: '',
          stderr: '! [rejected] HEAD -> main (stale info)',
        };
      }
      return baseRun(cmd, args, opts);
    };

    assert.throws(
      () =>
        pushBranchSafe({
          branchName: 'main',
          expectedHead: initialSha,
          remote: remoteDir,
          cwd: workDir,
          runCmd: racingRunCmd,
        }),
      (err) => {
        assert.equal(err.code, 'KB_GIT_PUSH_CONFLICT');
        assert.equal(err.details.branchName, 'main');
        assert.equal(err.details.expectedHead, initialSha);
        return true;
      },
    );
    assert.ok(headSha.length === 40);
  });
});
