#!/usr/bin/env node
// Step: Trusted publisher — applies validated patch to a fresh clone, checks secrets,
// commits as kb-labs-agent[bot] without --no-verify, verifies ancestry, publishes via
// stacked branded auto-fix PR (default publishMode: "pr") or direct safe push ("push"),
// and records the repair attempt in the durable ledger (S-440.5, S-440.9, S-440.10).
// Env: OWNER, REPO, BRANCH, FAILED_SHA, PATCH_FILE, PR_NUMBER, [WORKFLOW_RUN_ID], [PATCH_SUMMARY],
//      [VERIFICATION_SUMMARY], [AGENT_SESSION_ID], [LOGS_FILE], [PUBLISH_MODE],
//      [CI_AUTO_FIX_PUBLISH_MODE], [CI_AUTO_FIX_GIT_REMOTE], [CI_AUTO_FIX_LEDGER_PATH],
//      [CI_AUTO_FIX_SKIP_GH], [CI_AUTO_FIX_SKIP_PR_COMMENT], [CI_AUTO_FIX_CLONE_ROOT],
//      [KB_AGENT_GITHUB_APP_*]
import { existsSync, rmSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { emitKbOutput, ghComment, run, writeTemp } from './lib/kb.mjs';
import { buildGitAuthEnv, resolveGitHubAppAuth } from './lib/github-app-auth.mjs';
import { pushBranchSafe } from './commit-push.mjs';
import {
  buildAutoFixBranchName,
  buildBrandedAutoFixPr,
  buildBrandedCommitMessage,
  buildBrandedParentPrComment,
  createIsolatedClone,
  isProtectedOrQueueBranch,
  parseRemoteHeadSha,
  recordRepairAttempt,
  redactAndBoundLogs,
  removeCloneSafe,
  resolveCloneBaseDir,
  resolveLedgerPath,
  resolvePublishMode,
  resolveRemoteUrl,
  resolveTrustedSecretGuardPath,
  validateSha,
} from './ci-auto-fix-lib.mjs';

function isIdenticalRepairAlreadyPublished({
  remoteUrl,
  failedSha,
  patchFile,
  publishDir,
  baseDir,
  authEnv,
  runCmd,
}) {
  const parentRes = runCmd('git', ['rev-parse', 'HEAD^'], { cwd: publishDir, env: authEnv, allowFailure: true });
  const parentSha = parentRes.status === 0 ? validateSha((parentRes.stdout || '').trim()) : null;
  if (parentSha !== failedSha) {
    return false;
  }

  // Always verify deterministic tree equivalence so a different patch for the same failedSha never reuses an older repair commit.
  const remoteTree = (runCmd('git', ['rev-parse', 'HEAD^{tree}'], { cwd: publishDir, env: authEnv }).stdout || '').trim();
  const checkDir = createIsolatedClone({
    remoteUrl,
    sha: failedSha,
    baseDir,
    label: 'idemp',
    env: authEnv,
    runCmd,
  });
  try {
    const applyCheck = runCmd('git', ['apply', '--check', patchFile], { cwd: checkDir, env: authEnv, allowFailure: true });
    if (applyCheck.status !== 0) {
      return false;
    }
    runCmd('git', ['apply', patchFile], { cwd: checkDir, env: authEnv });
    runCmd('git', ['add', '-A'], { cwd: checkDir, env: authEnv });
    const expectedTree = (runCmd('git', ['write-tree'], { cwd: checkDir, env: authEnv }).stdout || '').trim();
    return Boolean(remoteTree && expectedTree && remoteTree === expectedTree);
  } finally {
    removeCloneSafe(checkDir);
  }
}

function applySecretGuardCommitAndVerify({
  publishDir,
  patchFile,
  failedSha,
  commitMsg,
  authEnv,
  runCmd,
}) {
  runCmd('git', ['apply', '--check', patchFile], { cwd: publishDir, env: authEnv });
  runCmd('git', ['apply', patchFile], { cwd: publishDir, env: authEnv });
  runCmd('git', ['add', '-A'], { cwd: publishDir, env: authEnv });

  const guardPath = resolveTrustedSecretGuardPath();
  runCmd('node', [guardPath, '--staged', '--cwd', publishDir], { cwd: publishDir, env: authEnv });

  runCmd('git', ['commit', '-m', commitMsg], { cwd: publishDir, env: authEnv });

  const ancestryRes = runCmd('git', ['merge-base', '--is-ancestor', failedSha, 'HEAD'], {
    cwd: publishDir,
    env: authEnv,
    allowFailure: true,
  });
  if (ancestryRes.status !== 0) {
    throw new Error(`Repair commit is not a descendant of failedSha ${failedSha}.`);
  }
}

function ensureBrandedFixPr({
  owner,
  repo,
  prNumber,
  branch,
  publishBranch,
  failedSha,
  headSha,
  runId,
  patchSummary,
  verificationSummary,
  agentSessionId,
  authorName,
  authEnv,
  runCmd,
}) {
  const repoFull = `${owner}/${repo}`;
  const { title, body } = buildBrandedAutoFixPr({
    owner,
    repo,
    prNumber,
    branch,
    publishBranch,
    failedSha,
    headSha,
    runId,
    patchSummary,
    verificationSummary,
    agentSessionId,
    authorName,
  });
  const bodyFile = writeTemp(body, 'kb-ci-autofix-pr-');
  try {
    const listRes = runCmd(
      'gh',
      [
        'pr',
        'list',
        '--repo',
        repoFull,
        '--head',
        publishBranch,
        '--base',
        branch,
        '--state',
        'open',
        '--json',
        'number,url,headRefName,headRefOid,baseRefName,isCrossRepository',
      ],
      { env: authEnv, allowFailure: true },
    );
    if (listRes.status !== 0) {
      throw new Error(
        `Failed to query existing auto-fix PR for ${repoFull}:${publishBranch}: ${(listRes.stderr || listRes.stdout || '').trim()}`,
      );
    }
    const existingList = JSON.parse(listRes.stdout || '[]');
    const matchingPrs = Array.isArray(existingList)
      ? existingList.filter(
          (pr) =>
            pr &&
            pr.isCrossRepository === false &&
            pr.headRefName === publishBranch &&
            pr.baseRefName === branch &&
            validateSha(pr.headRefOid) === headSha,
        )
      : [];
    if (matchingPrs.length > 1) {
      throw new Error(
        `Ambiguous open auto-fix PRs (${matchingPrs.length}) match ${publishBranch} -> ${branch} at ${headSha.slice(0, 10)}.`,
      );
    }
    if (Array.isArray(existingList) && existingList.length > 0 && matchingPrs.length === 0) {
      throw new Error(
        `Existing open PR(s) for ${publishBranch} -> ${branch} do not match expected same-repo headSha ${headSha.slice(0, 10)}.`,
      );
    }
    if (matchingPrs.length === 1) {
      const existing = matchingPrs[0];
      const editRes = runCmd(
        'gh',
        ['pr', 'edit', String(existing.number), '--repo', repoFull, '--title', title, '--body-file', bodyFile],
        { env: authEnv, allowFailure: true },
      );
      if (editRes.status !== 0) {
        throw new Error(
          `Failed to update existing auto-fix PR #${existing.number}: ${(editRes.stderr || editRes.stdout || '').trim()}`,
        );
      }
      return {
        fixPrNumber: String(existing.number),
        fixPrUrl: String(existing.url || ''),
      };
    }

    const createRes = runCmd(
      'gh',
      [
        'pr',
        'create',
        '--repo',
        repoFull,
        '--base',
        branch,
        '--head',
        publishBranch,
        '--title',
        title,
        '--body-file',
        bodyFile,
      ],
      { env: authEnv, allowFailure: true },
    );
    if (createRes.status !== 0) {
      throw new Error(
        `Failed to create auto-fix PR for ${publishBranch} -> ${branch}: ${(createRes.stderr || createRes.stdout || '').trim()}`,
      );
    }
    const createdUrl = (createRes.stdout || '').trim().split('\n').pop()?.trim() || '';
    const viewRes = runCmd(
      'gh',
      ['pr', 'view', publishBranch, '--repo', repoFull, '--json', 'number,url'],
      { env: authEnv, allowFailure: true },
    );
    if (viewRes.status === 0) {
      try {
        const viewed = JSON.parse(viewRes.stdout || '{}');
        return {
          fixPrNumber: viewed.number ? String(viewed.number) : '',
          fixPrUrl: String(viewed.url || createdUrl),
        };
      } catch {
        // Fall through to URL extraction from gh pr create stdout.
      }
    }
    const numMatch = /\/pull\/(\d+)/.exec(createdUrl);
    return {
      fixPrNumber: numMatch ? numMatch[1] : '',
      fixPrUrl: createdUrl,
    };
  } finally {
    try { rmSync(bodyFile, { force: true }); } catch { /* ignore */ }
  }
}

function postParentCommentIdempotent({
  prNumber,
  repoFull,
  headSha,
  body,
  authEnv,
  runCmd,
}) {
  const marker = `<!-- kb-labs-ci-autofix-id:${String(headSha).slice(0, 12)} -->`;
  const viewRes = runCmd(
    'gh',
    ['pr', 'view', String(prNumber), '--repo', repoFull, '--json', 'comments'],
    { env: authEnv, allowFailure: true },
  );
  if (viewRes.status !== 0) {
    throw new Error(
      `Failed to inspect existing comments on PR #${prNumber}: ${(viewRes.stderr || viewRes.stdout || '').trim()}`,
    );
  }
  const parsed = JSON.parse(viewRes.stdout || '{}');
  const comments = Array.isArray(parsed.comments) ? parsed.comments : [];
  if (comments.some((c) => c && typeof c.body === 'string' && c.body.includes(marker))) {
    return { posted: false, alreadyCommented: true };
  }
  const commentRes = ghComment({ kind: 'pr', number: prNumber, repoFull, body, allowFailure: false, env: authEnv, runCmd });
  if (commentRes && typeof commentRes.status === 'number' && commentRes.status !== 0) {
    throw new Error(
      `Failed to post parent PR #${prNumber} comment: ${(commentRes.stderr || commentRes.stdout || '').trim()}`,
    );
  }
  return { posted: true, alreadyCommented: false };
}

export async function publishRepairPatch({ env = process.env, runCmd = run, fetchImpl = fetch } = {}) {
  const owner = (env.OWNER || '').trim();
  const repo = (env.REPO || '').trim();
  const branch = (env.BRANCH || '').trim();
  const prNumber = (env.PR_NUMBER || '').trim();
  const runId = (env.WORKFLOW_RUN_ID || '').trim();
  const failedSha = validateSha(env.FAILED_SHA);
  const patchFile = (env.PATCH_FILE || '').trim();
  const logsFile = (env.LOGS_FILE || '').trim();
  const patchSummary = redactAndBoundLogs(env.PATCH_SUMMARY || '', { maxBytes: 4096, maxLines: 40 });
  const verificationSummary = redactAndBoundLogs(env.VERIFICATION_SUMMARY || '', { maxBytes: 2048, maxLines: 20 });
  const agentSessionId = (env.AGENT_SESSION_ID || '').trim();
  const skipGh = env.CI_AUTO_FIX_SKIP_GH === 'true';

  if (!owner || !repo || !branch || !failedSha || !patchFile || !existsSync(patchFile)) {
    throw new Error('Missing required OWNER, REPO, BRANCH, FAILED_SHA, or existing PATCH_FILE.');
  }
  if (isProtectedOrQueueBranch(branch)) {
    throw new Error(`Refusing to push autonomous repair to protected or queue branch "${branch}".`);
  }

  const publishMode = resolvePublishMode(env);
  if (publishMode === 'pr' && (!prNumber || !/^[1-9]\d*$/.test(prNumber))) {
    throw new Error('A valid positive numeric PR_NUMBER is required for publishMode "pr".');
  }

  const remoteUrl = resolveRemoteUrl(env);
  const auth = await resolveGitHubAppAuth({ env, repo, fetchImpl });
  const authEnv = buildGitAuthEnv({ baseEnv: env, remoteUrl, token: auth.token, author: auth.author });
  const baseDir = resolveCloneBaseDir(env);
  const ledgerPath = resolveLedgerPath(env);
  const commitMsg = buildBrandedCommitMessage({
    branch,
    prNumber,
    failedSha,
    runId,
    authorName: auth.author.login,
  });

  const publishDir = createIsolatedClone({
    remoteUrl,
    branch,
    baseDir,
    label: 'publish',
    env: authEnv,
    runCmd,
  });
  let fixCloneDir = null;
  let succeeded = false;

  try {
    const branchHead = validateSha(
      (runCmd('git', ['rev-parse', 'HEAD'], { cwd: publishDir, env: authEnv }).stdout || '').trim(),
    );

    if (publishMode === 'push') {
      if (branchHead !== failedSha) {
        const alreadyPublished =
          branchHead !== null &&
          isIdenticalRepairAlreadyPublished({
            remoteUrl,
            failedSha,
            patchFile,
            publishDir,
            baseDir,
            authEnv,
            runCmd,
          });
        if (alreadyPublished) {
          succeeded = true;
          return {
            pushed: false,
            alreadyPublished: true,
            sha: branchHead,
            headSha: branchHead,
            publishMode: 'push',
            publishBranch: branch,
            baseBranch: branch,
            fixPrNumber: '',
            fixPrUrl: '',
            author: auth.author.login,
            authMode: auth.mode,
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

      applySecretGuardCommitAndVerify({
        publishDir,
        patchFile,
        failedSha,
        commitMsg,
        authEnv,
        runCmd,
      });

      const pushResult = pushBranchSafe({
        branchName: branch,
        expectedHead: failedSha,
        remote: remoteUrl,
        cwd: publishDir,
        env: authEnv,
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

      if (!skipGh && env.CI_AUTO_FIX_SKIP_PR_COMMENT !== 'true' && prNumber && /^[1-9]\d*$/.test(prNumber)) {
        const body = buildBrandedParentPrComment({
          mode: 'push',
          owner,
          repo,
          prNumber,
          branch,
          publishBranch: branch,
          failedSha,
          headSha: pushResult.headSha,
          runId,
          patchSummary,
          authorName: auth.author.login,
        });
        postParentCommentIdempotent({
          prNumber,
          repoFull: `${owner}/${repo}`,
          headSha: pushResult.headSha,
          body,
          authEnv,
          runCmd,
        });
      }

      succeeded = true;
      return {
        ...pushResult,
        publishMode: 'push',
        publishBranch: branch,
        baseBranch: branch,
        fixPrNumber: '',
        fixPrUrl: '',
        author: auth.author.login,
        authMode: auth.mode,
        summary: `Published repair commit ${pushResult.headSha.slice(0, 10)} to ${branch}.`,
      };
    }

    // Default stacked PR mode: never mutate the target PR branch directly.
    if (branchHead !== failedSha) {
      const err = new Error(
        `Remote branch ${branch} head (${branchHead}) does not match expected failedSha (${failedSha})`,
      );
      err.code = 'KB_GIT_PUSH_CONFLICT';
      err.details = { branchName: branch, expectedHead: failedSha, remoteSha: branchHead };
      throw err;
    }

    const publishBranch = buildAutoFixBranchName({ prNumber, failedSha });
    const fixRemoteRef = `refs/heads/${publishBranch}`;
    const lsFixRes = runCmd('git', ['ls-remote', remoteUrl, fixRemoteRef], {
      cwd: publishDir,
      env: authEnv,
      allowFailure: true,
    });
    if (lsFixRes.status !== 0) {
      throw new Error(
        `Failed to query auto-fix branch ${fixRemoteRef}: ${(lsFixRes.stderr || lsFixRes.stdout || '').trim()}`,
      );
    }
    const existingTipSha = parseRemoteHeadSha(lsFixRes.stdout, fixRemoteRef);

    let pushed = false;
    let alreadyPublished = false;
    let headSha = '';

    if (existingTipSha) {
      fixCloneDir = createIsolatedClone({
        remoteUrl,
        branch: publishBranch,
        baseDir,
        label: 'publish-fix',
        env: authEnv,
        runCmd,
      });
      const identical = isIdenticalRepairAlreadyPublished({
        remoteUrl,
        failedSha,
        patchFile,
        publishDir: fixCloneDir,
        baseDir,
        authEnv,
        runCmd,
      });
      if (!identical) {
        const err = new Error(
          `Existing auto-fix branch ${publishBranch} head (${existingTipSha}) does not match this repair for ${failedSha}.`,
        );
        err.code = 'KB_GIT_PUSH_CONFLICT';
        err.details = { branchName: publishBranch, expectedHead: failedSha, remoteSha: existingTipSha };
        throw err;
      }
      pushed = false;
      alreadyPublished = true;
      headSha = existingTipSha;
    } else {
      runCmd('git', ['checkout', '-B', publishBranch, failedSha], { cwd: publishDir, env: authEnv });
      applySecretGuardCommitAndVerify({
        publishDir,
        patchFile,
        failedSha,
        commitMsg,
        authEnv,
        runCmd,
      });
      const pushResult = pushBranchSafe({
        branchName: publishBranch,
        expectedHead: undefined,
        remote: remoteUrl,
        cwd: publishDir,
        env: authEnv,
        runCmd,
      });
      pushed = pushResult.pushed;
      alreadyPublished = pushResult.alreadyPublished;
      headSha = pushResult.headSha;
    }

    let fixPrNumber = '';
    let fixPrUrl = '';
    if (!skipGh) {
      const prInfo = ensureBrandedFixPr({
        owner,
        repo,
        prNumber,
        branch,
        publishBranch,
        failedSha,
        headSha,
        runId,
        patchSummary,
        verificationSummary,
        agentSessionId,
        authorName: auth.author.login,
        authEnv,
        runCmd,
      });
      fixPrNumber = prInfo.fixPrNumber;
      fixPrUrl = prInfo.fixPrUrl;
    }

    recordRepairAttempt({
      ledgerPath,
      owner,
      repo,
      prNumber,
      failedSha,
      headSha,
      runId: runId || null,
    });

    if (!skipGh && env.CI_AUTO_FIX_SKIP_PR_COMMENT !== 'true') {
      const body = buildBrandedParentPrComment({
        mode: 'pr',
        owner,
        repo,
        prNumber,
        branch,
        publishBranch,
        failedSha,
        headSha,
        runId,
        fixPrNumber,
        fixPrUrl,
        patchSummary,
        authorName: auth.author.login,
      });
      postParentCommentIdempotent({
        prNumber,
        repoFull: `${owner}/${repo}`,
        headSha,
        body,
        authEnv,
        runCmd,
      });
    }

    succeeded = true;
    return {
      pushed,
      alreadyPublished,
      sha: headSha,
      headSha,
      publishMode: 'pr',
      publishBranch,
      baseBranch: branch,
      fixPrNumber,
      fixPrUrl,
      author: auth.author.login,
      authMode: auth.mode,
      summary: fixPrUrl
        ? `Published branded auto-fix PR ${fixPrUrl} (${publishBranch} -> ${branch}) at ${headSha.slice(0, 10)}.`
        : `Published auto-fix branch ${publishBranch} at ${headSha.slice(0, 10)} (base ${branch}).`,
    };
  } finally {
    removeCloneSafe(fixCloneDir);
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

async function main() {
  const result = await publishRepairPatch();
  console.log(result.summary);
  emitKbOutput(result);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
