#!/usr/bin/env node
// Step: Commit and Push
// Env: ISSUE_NUMBER, ISSUE_TITLE, BRANCH_NAME, EXPECTED_HEAD
import { pathToFileURL } from 'node:url';
import { run, workspaceRoot, emitKbOutput } from './lib/kb.mjs';

function parseRemoteRefSha(stdout, remoteRef) {
  const lines = (stdout || '').split('\n').map((line) => line.trim()).filter(Boolean);
  for (const line of lines) {
    const [sha, ref] = line.split(/\s+/);
    if (sha && ref === remoteRef) {
      return sha;
    }
  }
  return null;
}

/**
 * Push HEAD to refs/heads/<branchName> safely without blind --force.
 * - Idempotent when remote SHA already equals local HEAD SHA (S-440.5a).
 * - Fails with KB_GIT_PUSH_CONFLICT when expectedHead mismatches remote SHA (S-440.5b).
 */
export function pushBranchSafe({
  branchName,
  expectedHead,
  remote = 'origin',
  cwd,
  env,
  runCmd = run,
} = {}) {
  if (!branchName || typeof branchName !== 'string') {
    throw new Error('branchName is required for pushBranchSafe');
  }

  const execOpts = {
    ...(cwd ? { cwd } : {}),
    ...(env ? { env } : {}),
  };
  const remoteRef = `refs/heads/${branchName}`;
  const localSha = (runCmd('git', ['rev-parse', 'HEAD'], execOpts).stdout || '').trim();
  if (!localSha) {
    throw new Error('Failed to resolve local HEAD commit SHA');
  }

  const lsRes = runCmd('git', ['ls-remote', remote, remoteRef], { ...execOpts, allowFailure: true });
  if (lsRes.status !== 0) {
    const detail = (lsRes.stderr || lsRes.stdout || '').trim();
    const err = new Error(
      `Failed to query remote ref ${remote}/${remoteRef} (exit ${lsRes.status})${detail ? `: ${detail}` : ''}`,
    );
    err.code = 'KB_GIT_LS_REMOTE_FAILED';
    err.status = lsRes.status;
    err.stderr = lsRes.stderr;
    throw err;
  }
  const remoteSha = parseRemoteRefSha(lsRes.stdout, remoteRef);

  if (remoteSha && remoteSha === localSha) {
    return { pushed: false, alreadyPublished: true, sha: localSha, headSha: localSha };
  }

  const normalizedExpectedHead =
    typeof expectedHead === 'string' && expectedHead.trim().length > 0
      ? expectedHead.trim()
      : undefined;

  if (normalizedExpectedHead && remoteSha !== normalizedExpectedHead) {
    const err = new Error(
      remoteSha
        ? `Remote branch ${branchName} head (${remoteSha}) does not match expectedHead (${normalizedExpectedHead})`
        : `Remote branch ${branchName} does not exist, expected head (${normalizedExpectedHead})`,
    );
    err.code = 'KB_GIT_PUSH_CONFLICT';
    err.details = {
      branchName,
      expectedHead: normalizedExpectedHead,
      remoteSha,
    };
    throw err;
  }

  const pushArgs = !remoteSha
    ? ['push', remote, `HEAD:${remoteRef}`, `--force-with-lease=${remoteRef}:`]
    : normalizedExpectedHead
      ? [
          'push',
          remote,
          `HEAD:${remoteRef}`,
          `--force-with-lease=${remoteRef}:${normalizedExpectedHead}`,
        ]
      : ['push', remote, `HEAD:${remoteRef}`];

  const pushRes = runCmd('git', pushArgs, { ...execOpts, allowFailure: true });
  if (pushRes.status !== 0) {
    const detail = (pushRes.stderr || pushRes.stdout || '').trim();
    const isLeaseConflict = /stale info|rejected|non-fast-forward|fetch first/i.test(detail);
    const err = new Error(
      isLeaseConflict
        ? `Push to ${branchName} rejected due to concurrent remote update${detail ? `: ${detail}` : ''}`
        : `git ${pushArgs.join(' ')} exited ${pushRes.status}${detail ? `\n${detail}` : ''}`,
    );
    err.status = pushRes.status;
    err.stderr = pushRes.stderr;
    err.stdout = pushRes.stdout;
    if (isLeaseConflict) {
      err.code = 'KB_GIT_PUSH_CONFLICT';
      err.details = {
        branchName,
        expectedHead: normalizedExpectedHead ?? null,
        remoteSha,
      };
    }
    throw err;
  }

  return { pushed: true, alreadyPublished: false, sha: localSha, headSha: localSha };
}

function main() {
  process.chdir(workspaceRoot());

  const { BRANCH_NAME, EXPECTED_HEAD } = process.env;

  run('git', ['add', '-A']);
  run('git', ['reset', '-q', 'HEAD', '--', '.kb/run-artifacts', '.kb/ai-review', '.kb/qa/snapshots', 'PLAN.md'], { allowFailure: true });

  const staged = run('git', ['diff', '--cached', '--quiet'], { allowFailure: true });
  if (staged.status === 0) {
    console.log('No changes to commit.');
    emitKbOutput({ committed: false });
    process.exit(0);
  }

  // Fail closed before generating commit messages or pushing if any staged path/diff contains secrets.
  run('node', ['scripts/security/secret-guard.mjs', '--staged']);

  // Use the commit plugin to generate a meaningful conventional commit message
  // from the actual diff, instead of a generic hardcoded message.
  run('pnpm', ['kb', 'commit', 'commit', '--yes']);

  const pushResult = pushBranchSafe({
    branchName: BRANCH_NAME,
    expectedHead: EXPECTED_HEAD ? EXPECTED_HEAD.trim() : undefined,
  });
  emitKbOutput({ committed: true, ...pushResult });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
