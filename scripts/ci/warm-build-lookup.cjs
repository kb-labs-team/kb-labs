'use strict';

const DEFAULT_WAIT_MS = 240_000;
const DEFAULT_POLL_MS = 15_000;
const ARTIFACT_INDEX_GRACE_MS = 20_000;
const WARM_JOB = 'Build / Warm TypeScript';

const hasWarmJob = (jobs, predicate) => jobs.some(job => job.name === WARM_JOB && predicate(job));

/**
 * Find an artifact from the exact tested PR merge, or wait a bounded time for
 * a compatible producer and GitHub's artifact index. All API access is injected
 * so this can be tested without network calls or GitHub Actions.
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
    const artifactPendingUntil = new Map();
    for (const status of ['queued', 'in_progress']) {
      const runs = await api.listRuns({ workflowId: effectiveWorkflowId, event: 'pull_request', status });
      for (const run of runs) {
        if (run.id === currentRunId || run.head_repository?.full_name !== repoFullName) continue;
        const jobs = await api.getJobs(run.id);
        if (await isCompatible(run)) compatibleRunIds.add(run.id);
        const warmJob = jobs.find(job => job.name === WARM_JOB);
        if (!warmJob || !compatibleRunIds.has(run.id)) continue;
        if (['queued', 'in_progress'].includes(warmJob.status)) continue;
        compatibleRunIds.delete(run.id);
        if (warmJob.conclusion === 'success' && (!run.conclusion || run.conclusion === 'success')) {
          artifactPendingUntil.set(run.id, now() + ARTIFACT_INDEX_GRACE_MS);
        }
      }
    }
    if (compatibleRunIds.size === 0 && artifactPendingUntil.size === 0) return null;

    const deadline = now() + maxWaitMs;
    const totalDeadline = deadline + ARTIFACT_INDEX_GRACE_MS;
    while (compatibleRunIds.size > 0 || artifactPendingUntil.size > 0) {
      const allowedRunIds = new Set([...compatibleRunIds, ...artifactPendingUntil.keys()]);
      const candidate = await findArtifact(allowedRunIds);
      if (candidate) return candidate;

      const pendingAtStartOfPoll = new Set(artifactPendingUntil.keys());
      for (const runId of [...compatibleRunIds]) {
        const run = await api.getRun(runId);
        const jobs = await api.getJobs(runId);
        const warmJob = jobs.find(job => job.name === WARM_JOB);
        if (!(await isCompatible(run))) {
          compatibleRunIds.delete(runId);
        } else if (['queued', 'in_progress'].includes(run.status)
          && ['queued', 'in_progress'].includes(warmJob?.status) && now() < deadline) {
          // Keep waiting for a still-active exact producer, up to the single
          // absolute deadline established for this lookup.
        } else if (warmJob?.conclusion === 'success'
          && (!run.conclusion || run.conclusion === 'success')) {
          compatibleRunIds.delete(runId);
          artifactPendingUntil.set(runId, Math.min(now() + ARTIFACT_INDEX_GRACE_MS, totalDeadline));
        } else {
          // Failure, cancellation, stale identity, and timeout all fail closed
          // to the required cold build without spending the indexing grace.
          compatibleRunIds.delete(runId);
        }
      }
      for (const runId of pendingAtStartOfPoll) {
        const pendingDeadline = artifactPendingUntil.get(runId);
        if (pendingDeadline === undefined) continue;
        if (now() >= pendingDeadline) {
          artifactPendingUntil.delete(runId);
          continue;
        }
        const run = await api.getRun(runId);
        const jobs = await api.getJobs(runId);
        const warmJob = jobs.find(job => job.name === WARM_JOB);
        const runStillValid = ['queued', 'in_progress'].includes(run.status)
          || (run.status === 'completed' && run.conclusion === 'success');
        if (!runStillValid
          || warmJob?.conclusion !== 'success' || !(await isCompatible(run))) {
          artifactPendingUntil.delete(runId);
        }
      }
      if (compatibleRunIds.size === 0 && artifactPendingUntil.size === 0) return null;

      const activeWaitRemaining = compatibleRunIds.size > 0 ? Math.max(0, deadline - now()) : Infinity;
      const pendingWaitRemaining = artifactPendingUntil.size > 0
        ? Math.max(0, Math.min(...artifactPendingUntil.values()) - now()) : Infinity;
      const waitRemaining = Math.min(activeWaitRemaining, pendingWaitRemaining);
      if (waitRemaining <= 0) continue;
      await sleep(Math.min(pollMs, waitRemaining));
    }
    return null;
  } catch (error) {
    onError(error);
    return null;
  }
}

module.exports = { findWarmBuildCandidate };
