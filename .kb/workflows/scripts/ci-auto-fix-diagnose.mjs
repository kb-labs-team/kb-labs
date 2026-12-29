#!/usr/bin/env node
// Step: Diagnose GitHub CI (PR) failure safely before spawning an isolated repair agent (S-440.8, S-440.10).
// Env: OWNER, REPO, BRANCH, FAILED_SHA, [PR_NUMBER], [WORKFLOW_RUN_ID], [RUN_ATTEMPT],
//      [HEAD_REPO_ID], [BASE_REPO_ID], [CI_AUTO_FIX_GIT_REMOTE], [CI_AUTO_FIX_LOGS_FILE],
//      [CI_AUTO_FIX_LEDGER_PATH], [CI_AUTO_FIX_MAX_REPAIRS], [CI_AUTO_FIX_SKIP_GH],
//      [KB_AGENT_GITHUB_APP_*]
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { emitKbOutput, run, writeTemp } from './lib/kb.mjs';
import { buildGitAuthEnv, resolveGitHubAppAuth } from './lib/github-app-auth.mjs';
import {
  DEFAULT_MAX_REPAIRS_PER_PR,
  checkRepairBudget,
  countRemoteRepairCommits,
  isAutoFixBranch,
  isProtectedOrQueueBranch,
  isSameRepositoryPr,
  parseRemoteHeadSha,
  redactAndBoundLogs,
  resolveCloneBaseDir,
  resolveLedgerPath,
  resolveRemoteUrl,
  sweepOrphanClones,
  validateSha,
} from './ci-auto-fix-lib.mjs';

export async function diagnoseCiFailure({ env = process.env, runCmd = run, fetchImpl = fetch } = {}) {
  sweepOrphanClones(resolveCloneBaseDir(env));

  const owner = (env.OWNER || '').trim();
  const repo = (env.REPO || '').trim();
  const branch = (env.BRANCH || '').trim();
  const failedSha = validateSha(env.FAILED_SHA);
  const runId = (env.WORKFLOW_RUN_ID || '').trim();
  const runAttempt = (env.RUN_ATTEMPT || '').trim();
  const headRepoId = (env.HEAD_REPO_ID || '').trim();
  const baseRepoId = (env.BASE_REPO_ID || '').trim();
  const skipGh = env.CI_AUTO_FIX_SKIP_GH === 'true';

  if (!owner || !repo || !branch || !failedSha) {
    return {
      status: 'rejected',
      reason: 'invalid_inputs',
      summary: 'Missing required OWNER, REPO, BRANCH, or valid 40-char FAILED_SHA.',
    };
  }

  if (isProtectedOrQueueBranch(branch)) {
    return {
      status: 'rejected',
      reason: 'protected_or_queue_branch',
      summary: `Refusing autonomous CI repair on protected or queue branch "${branch}".`,
    };
  }

  if (isAutoFixBranch(branch)) {
    return {
      status: 'rejected',
      reason: 'autofix_branch_recursion',
      summary: `Refusing recursive autonomous CI repair on auto-fix branch "${branch}".`,
    };
  }

  if (headRepoId || baseRepoId) {
    if (!isSameRepositoryPr({ headRepoId, baseRepoId })) {
      return {
        status: 'rejected',
        reason: 'fork_pr_rejected',
        summary: `Refusing fork or unbound PR (headRepoId=${headRepoId || 'missing'}, baseRepoId=${baseRepoId || 'missing'}).`,
      };
    }
  } else if (skipGh) {
    return {
      status: 'rejected',
      reason: 'missing_repo_identity',
      summary: 'Missing HEAD_REPO_ID/BASE_REPO_ID while GitHub lookup is disabled.',
    };
  }

  const remoteUrl = resolveRemoteUrl(env);
  const auth = await resolveGitHubAppAuth({ env, repo, fetchImpl });
  const authEnv = buildGitAuthEnv({ baseEnv: env, remoteUrl, token: auth.token, author: auth.author });

  const remoteRef = `refs/heads/${branch}`;
  const lsRes = runCmd('git', ['ls-remote', remoteUrl, remoteRef], { env: authEnv, allowFailure: true });
  if (lsRes.status !== 0) {
    throw new Error(`Failed to query remote ref ${remoteRef}: ${(lsRes.stderr || lsRes.stdout || '').trim()}`);
  }
  const remoteSha = parseRemoteHeadSha(lsRes.stdout, remoteRef);
  if (!remoteSha) {
    return {
      status: 'superseded',
      reason: 'branch_deleted',
      summary: `Remote branch "${branch}" no longer exists.`,
    };
  }
  if (remoteSha !== failedSha) {
    return {
      status: 'superseded',
      reason: 'branch_head_advanced',
      summary: `Remote branch "${branch}" advanced from ${failedSha.slice(0, 10)} to ${remoteSha.slice(0, 10)}.`,
    };
  }

  let prNumber = (env.PR_NUMBER || '').trim();
  if (!skipGh) {
    const repoFull = `${owner}/${repo}`;
    const prRes = runCmd(
      'gh',
      [
        'pr',
        'list',
        '--repo',
        repoFull,
        '--head',
        branch,
        '--state',
        'open',
        '--json',
        'number,headRefName,headRefOid,baseRefName,isCrossRepository',
      ],
      { env: authEnv, allowFailure: true },
    );
    if (prRes.status !== 0) {
      throw new Error(`Failed to list open PRs for ${repoFull}:${branch}: ${(prRes.stderr || '').trim()}`);
    }
    const prs = JSON.parse(prRes.stdout || '[]');
    const matching = Array.isArray(prs)
      ? prs.filter(
          (pr) =>
            pr &&
            pr.isCrossRepository === false &&
            pr.headRefName === branch &&
            validateSha(pr.headRefOid) === failedSha &&
            (!prNumber || String(pr.number) === prNumber),
        )
      : [];
    if (matching.length === 0) {
      return {
        status: 'rejected',
        reason: 'pr_not_found_or_fork',
        summary: `No open same-repository PR matches branch "${branch}" at SHA ${failedSha.slice(0, 10)}.`,
      };
    }
    if (matching.length > 1) {
      return {
        status: 'rejected',
        reason: 'ambiguous_pr',
        summary: `Multiple open PRs (${matching.length}) match branch "${branch}" at SHA ${failedSha.slice(0, 10)}.`,
      };
    }
    prNumber = String(matching[0].number);
  }

  if (!prNumber || !/^[1-9]\d*$/.test(prNumber)) {
    return {
      status: 'rejected',
      reason: 'invalid_pr_number',
      summary: `Could not resolve a valid open PR number for branch "${branch}".`,
    };
  }

  const maxRepairsRaw = Number(env.CI_AUTO_FIX_MAX_REPAIRS);
  const maxRepairs =
    Number.isInteger(maxRepairsRaw) && maxRepairsRaw > 0 ? maxRepairsRaw : DEFAULT_MAX_REPAIRS_PER_PR;
  const ledgerPath = resolveLedgerPath(env);
  const budget = checkRepairBudget({ ledgerPath, owner, repo, prNumber, maxRepairs });
  const remoteAttempts = countRemoteRepairCommits({
    remoteUrl,
    branch,
    prNumber,
    baseDir: resolveCloneBaseDir(env),
    env: authEnv,
    runCmd,
  });
  const effectiveAttempts = Math.max(budget.attempts, remoteAttempts);
  if (effectiveAttempts >= maxRepairs) {
    return {
      status: 'rejected',
      reason: 'repair_budget_exceeded',
      summary: `Repair budget exhausted for ${owner}/${repo}#${prNumber} (${effectiveAttempts}/${budget.maxRepairs}).`,
    };
  }

  let rawLogs = '';
  if (env.CI_AUTO_FIX_LOGS_FILE) {
    rawLogs = readFileSync(env.CI_AUTO_FIX_LOGS_FILE, 'utf8');
  } else if (!skipGh && runId) {
    const repoFull = `${owner}/${repo}`;
    const ghArgs = ['run', 'view', runId, '--repo', repoFull, '--log-failed'];
    if (runAttempt && /^[1-9]\d*$/.test(runAttempt)) {
      ghArgs.push('--attempt', runAttempt);
    }
    const logRes = runCmd('gh', ghArgs, { env: authEnv, allowFailure: true });
    if (logRes.status !== 0) {
      throw new Error(`Failed to fetch failed CI logs for run ${runId}: ${(logRes.stderr || '').trim()}`);
    }
    rawLogs = logRes.stdout || '';
  }

  const redactedLogs = redactAndBoundLogs(rawLogs);
  const logsFile = writeTemp(redactedLogs, 'kb-ci-logs-');
  writeFileSync(logsFile, redactedLogs, 'utf8');

  return {
    status: 'diagnose_ok',
    prNumber,
    runId,
    runAttempt,
    logsFile,
    summary: redactAndBoundLogs(
      `Diagnosed ${owner}/${repo}#${prNumber} branch=${branch} sha=${failedSha.slice(0, 10)} (attempts ${effectiveAttempts}/${budget.maxRepairs}).`,
      { maxBytes: 4096, maxLines: 20 },
    ),
  };
}

async function main() {
  const result = await diagnoseCiFailure();
  console.log(result.summary);
  emitKbOutput(result);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
