#!/usr/bin/env node
// Step: Trusted publisher — applies validated patch to a fresh clone, checks secrets,
// commits without --no-verify, verifies ancestry, pushes via pushBranchSafe, and
// records the repair attempt in the durable ledger (S-440.5, S-440.9).
// Env: OWNER, REPO, BRANCH, FAILED_SHA, PATCH_FILE, PR_NUMBER, [WORKFLOW_RUN_ID], [PATCH_SUMMARY],
//      [LOGS_FILE], [CI_AUTO_FIX_GIT_REMOTE], [CI_AUTO_FIX_LEDGER_PATH], [CI_AUTO_FIX_SKIP_PR_COMMENT],
//      [CI_AUTO_FIX_CLONE_ROOT]
import { existsSync, rmSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { emitKbOutput, ghComment, run } from './lib/kb.mjs';
import { pushBranchSafe } from './commit-push.mjs';
import {
  createIsolatedClone,
  isProtectedOrQueueBranch,
  readRepairLedger,
  recordRepairAttempt,
  redactAndBoundLogs,
  removeCloneSafe,
  repairLedgerKey,
  resolveCloneBaseDir,
  resolveLedgerPath,
  resolveRemoteUrl,
  resolveTrustedSecretGuardPath,
  validateSha,
} from './ci-auto-fix-lib.mjs';

function isIdenticalRepairAlreadyPublished({
  remoteUrl,
  failedSha,
  branchHead,
  patchFile,
  publishDir,
  baseDir,
  ledgerPath,
  owner,
  repo,
  prNumber,
  runCmd,
}) {
  const parentRes = runCmd('git', ['rev-parse', 'HEAD^'], { cwd: publishDir, allowFailure: true });
  const parentSha = parentRes.status === 0 ? validateSha((parentRes.stdout || '').trim()) : null;
  if (parentSha !== failedSha) {
    return false;
  }

  try {
    const ledger = readRepairLedger(ledgerPath);
    const entry = ledger.entries[repairLedgerKey({ owner, repo, prNumber: prNumber || 'unknown' })];
    if (
      entry &&
      Array.isArray(entry.records) &&
      entry.records.some((r) => r && r.failedSha === failedSha && r.headSha === branchHead)
    ) {
      return true;
    }
  } catch {
    // Fall through to deterministic tree equivalence check.
  }

  const remoteTree = (runCmd('git', ['rev-parse', 'HEAD^{tree}'], { cwd: publishDir }).stdout || '').trim();
  const checkDir = createIsolatedClone({
    remoteUrl,
    sha: failedSha,
    baseDir,
    label: 'idemp',
    runCmd,
  });
  try {
    const applyCheck = runCmd('git', ['apply', '--check', patchFile], { cwd: checkDir, allowFailure: true });
    if (applyCheck.status !== 0) {
      return false;
    }
    runCmd('git', ['apply', patchFile], { cwd: checkDir });
    runCmd('git', ['add', '-A'], { cwd: checkDir });
    const expectedTree = (runCmd('git', ['write-tree'], { cwd: checkDir }).stdout || '').trim();
    return Boolean(remoteTree && expectedTree && remoteTree === expectedTree);
  } finally {
    removeCloneSafe(checkDir);
  }
}

export function publishRepairPatch({ env = process.env, runCmd = run } = {}) {
  const owner = (env.OWNER || '').trim();
  const repo = (env.REPO || '').trim();
  const branch = (env.BRANCH || '').trim();
  const prNumber = (env.PR_NUMBER || '').trim();
  const runId = (env.WORKFLOW_RUN_ID || '').trim();
  const failedSha = validateSha(env.FAILED_SHA);
  const patchFile = (env.PATCH_FILE || '').trim();
  const logsFile = (env.LOGS_FILE || '').trim();
  const patchSummary = redactAndBoundLogs(env.PATCH_SUMMARY || '', { maxBytes: 4096, maxLines: 40 });

  if (!owner || !repo || !branch || !failedSha || !patchFile || !existsSync(patchFile)) {
    throw new Error('Missing required OWNER, REPO, BRANCH, FAILED_SHA, or existing PATCH_FILE.');
  }
  if (isProtectedOrQueueBranch(branch)) {
    throw new Error(`Refusing to push autonomous repair to protected or queue branch "${branch}".`);
  }

  const remoteUrl = resolveRemoteUrl(env);
  const baseDir = resolveCloneBaseDir(env);
  const publishDir = createIsolatedClone({
    remoteUrl,
    branch,
    baseDir,
    label: 'publish',
    runCmd,
  });
  let succeeded = false;

  try {
    const ledgerPath = resolveLedgerPath(env);
    const branchHead = validateSha(
      (runCmd('git', ['rev-parse', 'HEAD'], { cwd: publishDir }).stdout || '').trim(),
    );
    if (branchHead !== failedSha) {
      const alreadyPublished =
        branchHead !== null &&
        isIdenticalRepairAlreadyPublished({
          remoteUrl,
          failedSha,
          branchHead,
          patchFile,
          publishDir,
          baseDir,
          ledgerPath,
          owner,
          repo,
          prNumber,
          runCmd,
        });
      if (alreadyPublished) {
        succeeded = true;
        return {
          pushed: false,
          alreadyPublished: true,
          sha: branchHead,
          headSha: branchHead,
          summary: `Repair commit ${branchHead.slice(0, 10)} already published on ${branch}.`,
        };
      }
      const err = new Error(
        `Remote branch ${branch} head (${branchHead}) does not match expected failedSha (${failedSha})`,
      );
      err.code = 'KB_GIT_PUSH_CONFLICT';
      err.details = { branchName: branch, expectedHead: failedSha, remoteSha: branchHead };
      throw err;
    }

    runCmd('git', ['apply', '--check', patchFile], { cwd: publishDir });
    runCmd('git', ['apply', patchFile], { cwd: publishDir });
    runCmd('git', ['add', '-A'], { cwd: publishDir });

    const guardPath = resolveTrustedSecretGuardPath();
    runCmd('node', [guardPath, '--staged', '--cwd', publishDir], { cwd: publishDir });

    const commitMsg = `fix(ci): repair CI failure on ${branch}${prNumber ? ` (#${prNumber})` : ''}`;
    runCmd('git', ['commit', '-m', commitMsg], { cwd: publishDir });

    const ancestryRes = runCmd('git', ['merge-base', '--is-ancestor', failedSha, 'HEAD'], {
      cwd: publishDir,
      allowFailure: true,
    });
    if (ancestryRes.status !== 0) {
      throw new Error(`Repair commit is not a descendant of failedSha ${failedSha}.`);
    }

    const pushResult = pushBranchSafe({
      branchName: branch,
      expectedHead: failedSha,
      remote: remoteUrl,
      cwd: publishDir,
      runCmd,
    });

    recordRepairAttempt({
      ledgerPath,
      owner,
      repo,
      prNumber: prNumber || 'unknown',
      failedSha,
      headSha: pushResult.headSha,
      runId: runId || null,
    });

    if (env.CI_AUTO_FIX_SKIP_PR_COMMENT !== 'true' && prNumber && /^[1-9]\d*$/.test(prNumber)) {
      const body = [
        `Autonomous CI repair pushed commit \`${pushResult.headSha.slice(0, 10)}\` (parent \`${failedSha.slice(0, 10)}\`).`,
        '',
        patchSummary || 'Targeted repair patch passed isolated verification.',
      ].join('\n');
      ghComment({ kind: 'pr', number: prNumber, repoFull: `${owner}/${repo}`, body });
    }

    succeeded = true;
    return {
      ...pushResult,
      summary: `Published repair commit ${pushResult.headSha.slice(0, 10)} to ${branch}.`,
    };
  } finally {
    removeCloneSafe(publishDir);
    // Keep patchFile/logsFile on failure (e.g. post-push ledger write error) so idempotent retry can re-verify tree equality.
    if (succeeded) {
      if (patchFile) {
        try { rmSync(patchFile, { force: true }); } catch { /* ignore */ }
      }
      if (logsFile) {
        try { rmSync(logsFile, { force: true }); } catch { /* ignore */ }
      }
    }
  }
}

function main() {
  const result = publishRepairPatch();
  console.log(result.summary);
  emitKbOutput(result);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
