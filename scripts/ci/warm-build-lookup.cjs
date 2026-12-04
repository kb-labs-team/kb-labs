'use strict';

const DEFAULT_WAIT_MS = 180_000;
const DEFAULT_POLL_MS = 15_000;
const WARM_JOB = 'Build / Warm TypeScript';

const hasWarmJob = (jobs, predicate) => jobs.some(job => job.name === WARM_JOB && predicate(job));

/**
 * Find an artifact from the exact tested PR merge, or wait briefly only when a
 * compatible producer is already queued/running. All API access is injected so
 * this can be tested without network calls or GitHub Actions.
 */
async function findWarmBuildCandidate({ api, repoFullName, repoId, currentRunId, workflowId, expected,
  artifactName, now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  maxWaitMs = DEFAULT_WAIT_MS, pollMs = DEFAULT_POLL_MS, onError = () => {} }) {
  let effectiveWorkflowId = workflowId;
  const isCompatible = async run => {
    if (!run || run.event !== 'pull_request' || run.workflow_id !== effectiveWorkflowId
      || run.head_repository?.full_name !== repoFullName || !/^[a-f0-9]{40}$/.test(run.head_sha ?? '')) return false;
    const prNumber = run.pull_requests?.[0]?.number;
    if (!Number.isInteger(prNumber)) return false;
    const pr = await api.getPullRequest(prNumber);
    if (!/^[a-f0-9]{40}$/.test(pr?.merge_commit_sha ?? '')) return false;
    const commit = await api.getCommit(pr.merge_commit_sha);
    return commit?.tree?.sha === expected.tree
      && commit?.parents?.[0]?.sha === expected.base
      && commit?.parents?.[1]?.sha === run.head_sha;
  };

  const findArtifact = async allowedRunIds => {
    const artifacts = await api.listArtifacts(artifactName);
    for (const artifact of artifacts) {
      const source = artifact.workflow_run;
      if (artifact.expired || artifact.name !== artifactName || source?.repository_id !== repoId
        || source?.head_repository_id !== repoId || !Number.isInteger(source?.id)
        || (allowedRunIds && !allowedRunIds.has(source.id))) continue;
      const run = await api.getRun(source.id);
      if (!(await isCompatible(run))) continue;
      const jobs = await api.getJobs(run.id);
      if (!hasWarmJob(jobs, job => job.conclusion === 'success')) continue;
      return { runId: run.id, name: artifact.name, headSha: run.head_sha };
    }
    return null;
  };

  try {
    const current = await api.getRun(currentRunId);
    effectiveWorkflowId ??= current.workflow_id;
    if (!Number.isInteger(effectiveWorkflowId)) return null;
    const completed = await findArtifact();
    if (completed) return completed;

    const compatibleRunIds = new Set();
    for (const status of ['queued', 'in_progress']) {
      const runs = await api.listRuns({ workflowId: effectiveWorkflowId, event: 'pull_request', status });
      for (const run of runs) {
        if (run.id === currentRunId || run.head_repository?.full_name !== repoFullName) continue;
        const jobs = await api.getJobs(run.id);
        if (!hasWarmJob(jobs, job => ['queued', 'in_progress'].includes(job.status))) continue;
        if (await isCompatible(run)) compatibleRunIds.add(run.id);
      }
    }
    if (compatibleRunIds.size === 0) return null;

    const deadline = now() + maxWaitMs;
    while (now() < deadline && compatibleRunIds.size > 0) {
      const candidate = await findArtifact(compatibleRunIds);
      if (candidate) return candidate;

      for (const runId of [...compatibleRunIds]) {
        const run = await api.getRun(runId);
        const jobs = await api.getJobs(runId);
        if (!['queued', 'in_progress'].includes(run.status)
          || !hasWarmJob(jobs, job => ['queued', 'in_progress'].includes(job.status))
          || !(await isCompatible(run))) compatibleRunIds.delete(runId);
      }
      if (compatibleRunIds.size > 0) await sleep(Math.min(pollMs, deadline - now()));
    }
    return null;
  } catch (error) {
    onError(error);
    return null;
  }
}

module.exports = { findWarmBuildCandidate };
