import { describe, it, expect } from 'vitest';
import {
  buildGithubHttpError,
  computeDurationMs,
  computeQueueMs,
  isFailingConclusion,
  mapWorkflowRunSummary,
  matchesEligibleJob,
} from '../../src/lib/workflow-runs.js';

describe('workflow-runs helpers', () => {
  it('isFailingConclusion identifies failure, timed_out, and cancelled', () => {
    expect(isFailingConclusion('failure')).toBe(true);
    expect(isFailingConclusion('timed_out')).toBe(true);
    expect(isFailingConclusion('cancelled')).toBe(true);
    expect(isFailingConclusion('success')).toBe(false);
    expect(isFailingConclusion('skipped')).toBe(false);
    expect(isFailingConclusion(null)).toBe(false);
    expect(isFailingConclusion(undefined)).toBe(false);
  });

  it('computeQueueMs calculates non-negative queue time or returns null for invalid/missing inputs', () => {
    expect(computeQueueMs('2026-12-27T10:00:00.000Z', '2026-12-27T10:00:15.000Z')).toBe(15_000);
    expect(computeQueueMs('2026-12-27T10:00:20.000Z', '2026-12-27T10:00:15.000Z')).toBe(0);
    expect(computeQueueMs(null, '2026-12-27T10:00:15.000Z')).toBeNull();
    expect(computeQueueMs('2026-12-27T10:00:00.000Z', undefined)).toBeNull();
    expect(computeQueueMs('not-a-date', '2026-12-27T10:00:15.000Z')).toBeNull();
  });

  it('computeDurationMs computes elapsed time only for completed runs', () => {
    expect(computeDurationMs('completed', '2026-12-27T10:00:10.000Z', '2026-12-27T10:01:10.000Z')).toBe(60_000);
    expect(computeDurationMs('completed', '2026-12-27T10:02:10.000Z', '2026-12-27T10:01:10.000Z')).toBe(0);
    expect(computeDurationMs('in_progress', '2026-12-27T10:00:10.000Z', '2026-12-27T10:01:10.000Z')).toBeNull();
    expect(computeDurationMs('completed', null, '2026-12-27T10:01:10.000Z')).toBeNull();
    expect(computeDurationMs('completed', 'invalid', '2026-12-27T10:01:10.000Z')).toBeNull();
  });

  it('mapWorkflowRunSummary maps raw GitHub payload and defaults missing optional fields', () => {
    expect(mapWorkflowRunSummary({
      id: 901,
      name: 'CI',
      workflow_id: 12,
      path: '.github/workflows/ci.yml',
      head_branch: 'master',
      head_sha: 'deadbeef',
      run_number: 100,
      run_attempt: 2,
      event: 'workflow_dispatch',
      status: 'completed',
      conclusion: 'success',
      html_url: 'https://github.com/acme/myrepo/actions/runs/901',
      created_at: '2026-12-27T09:00:00.000Z',
      run_started_at: '2026-12-27T09:00:10.000Z',
      updated_at: '2026-12-27T09:01:10.000Z',
    })).toEqual({
      runId: 901,
      name: 'CI',
      workflowId: 12,
      path: '.github/workflows/ci.yml',
      branch: 'master',
      headSha: 'deadbeef',
      runNumber: 100,
      attempt: 2,
      event: 'workflow_dispatch',
      status: 'completed',
      conclusion: 'success',
      htmlUrl: 'https://github.com/acme/myrepo/actions/runs/901',
      createdAt: '2026-12-27T09:00:00.000Z',
      runStartedAt: '2026-12-27T09:00:10.000Z',
      updatedAt: '2026-12-27T09:01:10.000Z',
      queueMs: 10_000,
      durationMs: 60_000,
    });

    expect(mapWorkflowRunSummary({ id: 42 })).toEqual({
      runId: 42,
      name: '',
      workflowId: 0,
      path: '',
      branch: '',
      headSha: '',
      runNumber: 0,
      attempt: 1,
      event: '',
      status: '',
      conclusion: null,
      htmlUrl: '',
      createdAt: '',
      runStartedAt: null,
      updatedAt: '',
      queueMs: null,
      durationMs: null,
    });
  });

  // case: S-460.3
  it('S-460.3: buildGithubHttpError redacts secrets, bounds detail to 240 chars, and handles empty bodies', async () => {
    const res = new Response(
      JSON.stringify({ message: `Bad credentials Bearer secret-token-xyz ghp_supersecret ${'x'.repeat(300)}` }),
      { status: 401 },
    );
    const err = await buildGithubHttpError(res);
    expect(err.message).toContain('GitHub 401:');
    expect(err.message).not.toContain('secret-token-xyz');
    expect(err.message).not.toContain('ghp_supersecret');
    expect(err.message.replace('GitHub 401: ', '').length).toBeLessThanOrEqual(240);

    const emptyErr = await buildGithubHttpError(new Response(null, { status: 502 }));
    expect(emptyErr.message).toBe('GitHub 502');
  });

  // case: S-460.5
  it('S-460.5: matchesEligibleJob matches exact names and trailing-* prefixes only', () => {
    expect(matchesEligibleJob('verify-linux', ['verify-linux', 'smoke-*'])).toBe(true);
    expect(matchesEligibleJob('smoke-macos-arm64', ['verify-linux', 'smoke-*'])).toBe(true);
    expect(matchesEligibleJob('verify-macos', ['verify-linux', 'smoke-*'])).toBe(false);
    expect(matchesEligibleJob('publish-prod', ['smoke-*'])).toBe(false);
    expect(matchesEligibleJob('smoke-linux', [])).toBe(false);
  });
});
