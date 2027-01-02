/**
 * Integration tests for `approve-and-execute-plan-handler.ts` (`S-509.4`).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PluginError, toErrorEnvelope, type PluginContextV3 } from '@kb-labs/sdk';
import { mockLogger } from '@kb-labs/sdk/testing';
import { afterEach, describe, expect, it } from 'vitest';
import type { TaskPlan } from '../../contracts/index.js';
import { createProjectSessionManager } from '../../core/index.js';
import { approveAndExecutePlanHandler } from './approve-and-execute-plan-handler.js';

const temps: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kb-m4-approve-exec-'));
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

describe('approve-and-execute-plan-handler (S-509.4)', () => {
  // case: S-509.4
  it('returns 404 when plan file is missing and 409 KB_ACTIVITY_CONFLICT on stale revision', async () => {
    const cwd = makeDir();
    const ctx = makeCtx(cwd);
    const manager = createProjectSessionManager(ctx);
    const session = await manager.createSession({ mode: 'plan', task: 'Ship plan', agentId: 'orchestrator' });

    await expect(
      approveAndExecutePlanHandler.execute(ctx, {
        params: { sessionId: session.id },
        body: { revision: 'rev-1', tier: 'medium', effort: 'default', toolPolicy: { mode: 'ask' } },
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof PluginError && err.statusCode === 404);

    const planPath = manager.getSessionPlanPath(session.id);
    mkdirSync(dirname(planPath), { recursive: true });
    const plan: TaskPlan = {
      id: 'plan-1',
      sessionId: session.id,
      task: 'Ship plan',
      mode: 'plan',
      complexity: 'small',
      status: 'draft',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      phases: [],
    };
    writeFileSync(planPath, JSON.stringify(plan, null, 2), 'utf-8');

    await expect(
      approveAndExecutePlanHandler.execute(ctx, {
        params: { sessionId: session.id },
        body: { revision: 'stale-rev', tier: 'medium', effort: 'default', toolPolicy: { mode: 'ask' } },
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PluginError && err.statusCode === 409 && toErrorEnvelope(err).code === 'KB_ACTIVITY_CONFLICT',
    );
  });
});
