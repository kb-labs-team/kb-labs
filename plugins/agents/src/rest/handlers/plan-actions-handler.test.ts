/**
 * Integration tests for 1-click plan approve-and-execute and inline plan feedback (`S-509.4`).
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PluginError, toErrorEnvelope, type PluginContextV3 } from '@kb-labs/sdk';
import { mockLogger } from '@kb-labs/sdk/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TaskPlan } from '../../contracts/index.js';
import { createProjectSessionManager } from '../../core/index.js';
import { planRevision } from '../plan-revision.js';
import { SessionControls } from '../session-controls.js';
import { approveAndExecutePlanHandler } from './approve-and-execute-plan-handler.js';
import { planFeedbackHandler } from './plan-feedback-handler.js';
import runHandler from './run-handler.js';

const temps: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kb-m4-plan-'));
  temps.push(dir);
  return dir;
}

function makeCtx(cwd: string): PluginContextV3 {
  return {
    cwd,
    host: 'rest',
    tenantId: 'tenant-a',
    projectId: 'proj-a',
    platform: { logger: mockLogger() },
    runtime: {},
  } as unknown as PluginContextV3;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (temps.length > 0) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe('approve-and-execute & plan-feedback handlers (S-509.4)', () => {
  it('atomically approves and executes a draft plan, rejects stale/executed revisions, and submits plan revision feedback', async () => {
    const cwd = makeDir();
    const ctx = makeCtx(cwd);
    const manager = createProjectSessionManager(ctx);
    const session = await manager.createSession({ mode: 'plan', task: 'Build search', agentId: 'orchestrator' });
    const planPath = manager.getSessionPlanPath(session.id);
    mkdirSync(dirname(planPath), { recursive: true });

    const plan: TaskPlan = {
      id: 'plan-1',
      sessionId: session.id,
      task: 'Build search',
      mode: 'plan',
      complexity: 'medium',
      status: 'draft',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      phases: [
        {
          id: 'p1',
          name: 'API',
          description: 'Implement API endpoints',
          dependencies: [],
          status: 'pending',
          steps: [
            {
              id: 's1',
              action: 'Add /search handler',
              expectedOutcome: 'Search handler responds with redacted matches',
              status: 'pending',
            },
          ],
        },
      ],
      markdown: '## Plan\n1. Add /search handler',
    };
    writeFileSync(planPath, JSON.stringify(plan, null, 2), 'utf8');
    const rev = planRevision(plan);

    const runSpy = vi.spyOn(runHandler, 'execute').mockImplementation(async (_ctx, input) => {
      const body = input.body as { task: string; mode?: string };
      return {
        runId: body.mode === 'plan' ? 'run-revise' : 'run-exec',
        sessionId: session.id,
        eventsPath: `/v1/ws/plugins/agents/session/${session.id}`,
        status: 'started',
        startedAt: new Date().toISOString(),
        userTurn: await manager.createUserTurn(session.id, body.task, body.mode === 'plan' ? 'run-revise' : 'run-exec'),
      };
    });

    // Empty feedback rejected.
    await expect(
      planFeedbackHandler.execute(ctx, { params: { sessionId: session.id }, body: { revision: rev, feedback: '   ' } }),
    ).rejects.toThrow(/empty/i);

    // Secured non-owner CANNOT approve/execute or submit feedback on another user's plan (403).
    await SessionControls.saveProvenance(cwd, session.id, { ownerUserId: 'usr_owner', origin: { kind: 'studio' } });
    const otherCtx = {
      ...ctx,
      hostContext: { securedMode: true, authContext: { source: 'browser-session', userId: 'usr_other' } },
      caller: {
        authenticated: true,
        userId: 'usr_other',
        permissions: ['plugin:@kb-labs/agents:run'],
        hasPermission: (p: string) => p === 'plugin:@kb-labs/agents:run',
      },
    } as unknown as PluginContextV3;
    await expect(
      approveAndExecutePlanHandler.execute(otherCtx, { params: { sessionId: session.id }, body: { revision: rev } }),
    ).rejects.toSatisfy((err: unknown) => err instanceof PluginError && err.statusCode === 403 && toErrorEnvelope(err).code === 'KB_AUTH_FORBIDDEN');
    await expect(
      planFeedbackHandler.execute(otherCtx, { params: { sessionId: session.id }, body: { revision: rev, feedback: 'hijack' } }),
    ).rejects.toSatisfy((err: unknown) => err instanceof PluginError && err.statusCode === 403 && toErrorEnvelope(err).code === 'KB_AUTH_FORBIDDEN');

    // Oversize feedback returns canonical HTTP 400 (NEVER 500 KB_PLUGIN_CONTRACT_VIOLATION).
    await expect(
      planFeedbackHandler.execute(ctx, { params: { sessionId: session.id }, body: { revision: rev, feedback: 'x'.repeat(10_005) } }),
    ).rejects.toSatisfy((err: unknown) => {
      const env = toErrorEnvelope(err);
      return err instanceof PluginError && err.statusCode === 400 && env.code === 'KB_RUNTIME_INPUT_INVALID';
    });

    // Stale revision returns canonical HTTP 409 KB_ACTIVITY_CONFLICT (NEVER 500).
    await expect(
      approveAndExecutePlanHandler.execute(ctx, { params: { sessionId: session.id }, body: { revision: 'deadbeef' } }),
    ).rejects.toSatisfy((err: unknown) => {
      const env = toErrorEnvelope(err);
      return err instanceof PluginError && err.statusCode === 409 && env.code === 'KB_ACTIVITY_CONFLICT';
    });

    // Rollback check: if runHandler throws during planFeedback, plan.json MUST be restored verbatim.
    const originalPlanJson = readFileSync(planPath, 'utf8');
    runSpy.mockRejectedValueOnce(new Error('Simulated startup failure'));
    await expect(
      planFeedbackHandler.execute(ctx, { params: { sessionId: session.id }, body: { revision: rev, feedback: 'Temporary' } }),
    ).rejects.toThrow(/Simulated startup failure/);
    expect(readFileSync(planPath, 'utf8')).toBe(originalPlanJson);

    // Submit feedback -> saves revisionFeedback, starts mode:'plan' revision run, AND returns NEW post-feedback revision.
    const fbRes = await planFeedbackHandler.execute(ctx, {
      params: { sessionId: session.id },
      body: { revision: rev, feedback: 'Also redact secrets from snippets.' },
    });
    expect(fbRes.runId).toBe('run-revise');
    expect(runSpy).toHaveBeenLastCalledWith(
      ctx,
      expect.objectContaining({
        body: expect.objectContaining({
          mode: 'plan',
          task: expect.stringContaining('Also redact secrets from snippets.'),
        }),
      }),
    );

    const afterFeedback = JSON.parse(readFileSync(planPath, 'utf8')) as TaskPlan;
    expect(afterFeedback.status).toBe('draft');
    expect(afterFeedback.revisionFeedback).toBe('Also redact secrets from snippets.');

    // Returned revision MUST match the new post-feedback revision!
    const updatedRev = planRevision(afterFeedback);
    expect(fbRes.revision).toBe(updatedRev);
    const execRes = await approveAndExecutePlanHandler.execute(ctx, {
      params: { sessionId: session.id },
      body: { revision: updatedRev, comment: 'LGTM' },
    });
    expect(execRes.runId).toBe('run-exec');
    expect(execRes.revision).toBe(updatedRev);
    expect(execRes.approvedAt).toBeTruthy();

    const afterExec = JSON.parse(readFileSync(planPath, 'utf8')) as TaskPlan;
    expect(afterExec.status).toBe('in_progress');
    expect(afterExec.approvalRevision).toBe(updatedRev);

    // Already-executed plan rejects second approve-and-execute and feedback with HTTP 409.
    await expect(
      approveAndExecutePlanHandler.execute(ctx, { params: { sessionId: session.id }, body: { revision: updatedRev } }),
    ).rejects.toSatisfy((err: unknown) => err instanceof PluginError && err.statusCode === 409 && toErrorEnvelope(err).code === 'KB_ACTIVITY_CONFLICT');
    await expect(
      planFeedbackHandler.execute(ctx, { params: { sessionId: session.id }, body: { revision: updatedRev, feedback: 'too late' } }),
    ).rejects.toSatisfy((err: unknown) => err instanceof PluginError && err.statusCode === 409 && toErrorEnvelope(err).code === 'KB_ACTIVITY_CONFLICT');
  });
});
