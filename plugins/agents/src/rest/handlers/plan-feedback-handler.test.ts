/**
 * Integration tests for `plan-feedback-handler.ts` (`S-509.4`).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PluginError, toErrorEnvelope, type PluginContextV3 } from '@kb-labs/sdk';
import { mockLogger } from '@kb-labs/sdk/testing';
import { afterEach, describe, expect, it } from 'vitest';
import type { TaskPlan } from '../../contracts/index.js';
import { createProjectSessionManager } from '../../core/index.js';
import { planFeedbackHandler } from './plan-feedback-handler.js';

const temps: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kb-m4-plan-fb-'));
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
  while (temps.length > 0) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe('plan-feedback-handler (S-509.4)', () => {
  // case: S-509.4
  it('rejects empty feedback with 400 and stale plan revisions with 409 KB_ACTIVITY_CONFLICT', async () => {
    const cwd = makeDir();
    const ctx = makeCtx(cwd);
    const manager = createProjectSessionManager(ctx);
    const session = await manager.createSession({ mode: 'plan', task: 'Revise plan', agentId: 'orchestrator' });

    await expect(
      planFeedbackHandler.execute(ctx, {
        params: { sessionId: session.id },
        body: { revision: 'rev-1', feedback: '   ' },
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PluginError && err.statusCode === 400 && toErrorEnvelope(err).code === 'KB_RUNTIME_INPUT_INVALID',
    );

    const planPath = manager.getSessionPlanPath(session.id);
    mkdirSync(dirname(planPath), { recursive: true });
    const plan: TaskPlan = {
      id: 'plan-1',
      sessionId: session.id,
      task: 'Revise plan',
      mode: 'plan',
      complexity: 'small',
      status: 'draft',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      phases: [],
    };
    writeFileSync(planPath, JSON.stringify(plan, null, 2), 'utf-8');

    await expect(
      planFeedbackHandler.execute(ctx, {
        params: { sessionId: session.id },
        body: { revision: 'stale-rev', feedback: 'Please split phase 1' },
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PluginError && err.statusCode === 409 && toErrorEnvelope(err).code === 'KB_ACTIVITY_CONFLICT',
    );
  });
});
