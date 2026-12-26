import { describe, expect, it } from 'vitest';
import { createInMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import { EventInboxStore } from '../event-inbox-store.js';
import { ExecutionMeteringJournal } from '../metering-journal.js';
import {
  PlatformMetaEventEmitter,
  detectMissedSchedules,
  type MetaEventEmitResult,
} from '../meta-events.js';
import { CorrelationRollupStore } from '../correlation-rollup.js';

function assertAccepted(result: MetaEventEmitResult): string {
  expect(result.status).toBe('accepted');
  if (result.status !== 'accepted') {
    throw new Error(`Expected accepted, got ${result.status}`);
  }
  return result.eventId;
}

function assertDuplicate(result: MetaEventEmitResult): string {
  expect(result.status).toBe('duplicate');
  if (result.status !== 'duplicate') {
    throw new Error(`Expected duplicate, got ${result.status}`);
  }
  return result.eventId;
}

describe('PlatformMetaEventEmitter', () => {
  // case: S-443.1, S-443.3, S-443.4
  it('ingests all 5 platform meta-events cleanly and deduplicates idempotently via EventInboxStore', async () => {
    const fixedNow = new Date('2026-12-26T02:00:00.000Z');
    const docs = createInMemoryDocumentDatabase({ now: () => fixedNow.getTime() });
    const inbox = new EventInboxStore({ docs, now: () => fixedNow.getTime() });
    const emitter = new PlatformMetaEventEmitter({ inbox, now: () => fixedNow });

    // 1. workflow.run.completed
    const completed1 = await emitter.emitWorkflowRunCompleted({
      tenantId: 'tenant-1',
      projectId: 'proj-a',
      runId: 'run-101',
      workflowId: 'wf-nightly',
      status: 'completed',
      outputs: { prUrl: 'https://example.test/pr/1' },
      durationMs: 4200,
      correlationId: 'corr-1',
    });
    const completed1EventId = assertAccepted(completed1);
    expect(completed1.deliveryId).toBe('wf-run:run-101:completed');

    const completed2 = await emitter.emitWorkflowRunCompleted({
      tenantId: 'tenant-1',
      projectId: 'proj-a',
      runId: 'run-101',
      workflowId: 'wf-nightly',
      durationMs: 4200,
      correlationId: 'corr-1',
    });
    expect(assertDuplicate(completed2)).toBe(completed1EventId);

    const completedRecord = await inbox.getEvent(completed1EventId);
    expect(completedRecord?.event).toMatchObject({
      type: 'workflow.run.completed',
      source: 'workflow',
      tenantId: 'tenant-1',
      projectId: 'proj-a',
      correlationId: 'corr-1',
      data: {
        runId: 'run-101',
        workflowId: 'wf-nightly',
        projectId: 'proj-a',
        tenantId: 'tenant-1',
        status: 'completed',
        outputs: { prUrl: 'https://example.test/pr/1' },
        durationMs: 4200,
      },
    });

    // 2. workflow.run.failed
    const failed1 = await emitter.emitWorkflowRunFailed({
      tenantId: 'tenant-1',
      projectId: 'proj-a',
      runId: 'run-102',
      workflowId: 'wf-nightly',
      errorCode: 'STEP_TIMEOUT',
      errorMessage: 'Step timed out after 30s',
      failedStepId: 'step-test',
      correlationId: 'corr-1',
    });
    const failed1EventId = assertAccepted(failed1);
    expect(failed1.deliveryId).toBe('wf-run:run-102:failed');

    const failedDup = await emitter.emitWorkflowRunFailed({
      tenantId: 'tenant-1',
      projectId: 'proj-a',
      runId: 'run-102',
      workflowId: 'wf-nightly',
      errorCode: 'STEP_TIMEOUT',
      errorMessage: 'Step timed out after 30s',
    });
    expect(assertDuplicate(failedDup)).toBe(failed1EventId);

    const failedRecord = await inbox.getEvent(failed1EventId);
    expect(failedRecord?.event).toMatchObject({
      type: 'workflow.run.failed',
      source: 'workflow',
      data: {
        runId: 'run-102',
        errorCode: 'STEP_TIMEOUT',
        errorMessage: 'Step timed out after 30s',
        failedStepId: 'step-test',
      },
    });

    // 3. workflow.approval.requested
    const approval1 = await emitter.emitWorkflowApprovalRequested({
      tenantId: 'tenant-1',
      projectId: 'proj-a',
      approvalId: 'appr-7',
      runId: 'run-103',
      stepId: 'step-deploy',
      title: 'Approve production rollout',
      correlationId: 'corr-1',
    });
    const approval1EventId = assertAccepted(approval1);
    expect(approval1.deliveryId).toBe('wf-approval:appr-7:requested');

    const approvalDup = await emitter.emitWorkflowApprovalRequested({
      tenantId: 'tenant-1',
      projectId: 'proj-a',
      approvalId: 'appr-7',
      runId: 'run-103',
      stepId: 'step-deploy',
      title: 'Approve production rollout',
    });
    expect(assertDuplicate(approvalDup)).toBe(approval1EventId);

    const approvalRecord = await inbox.getEvent(approval1EventId);
    expect(approvalRecord?.event).toMatchObject({
      type: 'workflow.approval.requested',
      source: 'workflow',
      data: {
        approvalId: 'appr-7',
        runId: 'run-103',
        stepId: 'step-deploy',
        title: 'Approve production rollout',
      },
    });

    // 4. metering.budget.threshold_reached (idempotent per project + period + thresholdPct)
    const budget1 = await emitter.emitBudgetThresholdReached({
      tenantId: 'tenant-1',
      projectId: 'proj-a',
      periodKey: '2026-12-26T01',
      thresholdPct: 100,
      currentUsage: 1.05,
      limit: 1.0,
      meterKind: 'cost-usd',
    });
    const budget1EventId = assertAccepted(budget1);
    expect(budget1.deliveryId).toBe('budget:proj-a:2026-12-26T01:100');

    const budgetDup = await emitter.emitBudgetThresholdReached({
      tenantId: 'tenant-1',
      projectId: 'proj-a',
      periodKey: '2026-12-26T01',
      thresholdPct: 100,
      currentUsage: 1.4,
      limit: 1.0,
      meterKind: 'cost-usd',
    });
    expect(assertDuplicate(budgetDup)).toBe(budget1EventId);

    const budgetRecord = await inbox.getEvent(budget1EventId);
    expect(budgetRecord?.event).toMatchObject({
      type: 'metering.budget.threshold_reached',
      source: 'metering',
      data: {
        thresholdPct: 100,
        currentUsage: 1.05,
        limit: 1.0,
        meterKind: 'cost-usd',
      },
    });

    // 5. workflow.schedule.missed
    const expectedIso = '2026-12-26T01:00:00.000Z';
    const missed1 = await emitter.emitScheduleMissed({
      tenantId: 'tenant-1',
      projectId: 'proj-a',
      scheduleId: 'sched-digest',
      expectedRunAtIso: expectedIso,
      overdueMs: 600_000,
    });
    const missed1EventId = assertAccepted(missed1);
    expect(missed1.deliveryId).toBe(`schedule-missed:sched-digest:${expectedIso}`);

    const missedDup = await emitter.emitScheduleMissed({
      tenantId: 'tenant-1',
      projectId: 'proj-a',
      scheduleId: 'sched-digest',
      expectedRunAtIso: expectedIso,
      overdueMs: 900_000,
    });
    expect(assertDuplicate(missedDup)).toBe(missed1EventId);

    const missedRecord = await inbox.getEvent(missed1EventId);
    expect(missedRecord?.event).toMatchObject({
      type: 'workflow.schedule.missed',
      source: 'workflow',
      data: {
        scheduleId: 'sched-digest',
        expectedRunAtIso: expectedIso,
        overdueMs: 600_000,
      },
    });
  });
});

describe('detectMissedSchedules', () => {
  // case: S-443.4
  it('flags schedules overdue past grace period and ignores on-time or already-executed schedules', () => {
    const expectedMs = Date.parse('2026-12-26T01:00:00.000Z');
    const gracePeriodMs = 5 * 60 * 1000;
    const nowMs = expectedMs + gracePeriodMs + 60_000; // 6 minutes late (past 5m grace)

    const missed = detectMissedSchedules(
      [
        {
          scheduleId: 'sched-overdue',
          tenantId: 'tenant-1',
          projectId: 'proj-a',
          expectedRunAtMs: expectedMs,
          lastRunAtMs: expectedMs - 60 * 60 * 1000,
          gracePeriodMs,
        },
        {
          scheduleId: 'sched-never-run',
          tenantId: 'tenant-1',
          projectId: 'proj-a',
          expectedRunAtMs: expectedMs,
          lastRunAtMs: null,
          gracePeriodMs,
        },
        {
          scheduleId: 'sched-already-ran',
          tenantId: 'tenant-1',
          projectId: 'proj-a',
          expectedRunAtMs: expectedMs,
          lastRunAtMs: expectedMs + 10_000,
          gracePeriodMs,
        },
        {
          scheduleId: 'sched-within-grace',
          tenantId: 'tenant-1',
          projectId: 'proj-a',
          expectedRunAtMs: expectedMs + 2 * 60 * 1000, // 4 min late <= 5m grace
          lastRunAtMs: expectedMs - 60 * 60 * 1000,
          gracePeriodMs,
        },
        {
          scheduleId: 'sched-exact-grace-boundary',
          tenantId: 'tenant-1',
          projectId: 'proj-a',
          expectedRunAtMs: nowMs - gracePeriodMs, // elapsed === grace (not >)
          lastRunAtMs: null,
          gracePeriodMs,
        },
      ],
      nowMs,
    );

    expect(missed.map((m) => m.scheduleId)).toEqual(['sched-overdue', 'sched-never-run']);
    expect(missed[0]).toMatchObject({
      scheduleId: 'sched-overdue',
      tenantId: 'tenant-1',
      projectId: 'proj-a',
      expectedRunAtIso: '2026-12-26T01:00:00.000Z',
      overdueMs: 6 * 60 * 1000,
    });
    expect(missed[1]?.lastRunAtMs).toBeNull();
  });
});

describe('CorrelationRollupStore', () => {
  // case: S-444.4, S-444.5
  it('isolates runs and metering costs strictly by allowedProjectIds with zero cross-project oracle leakage', async () => {
    let now = 1_700_000_000_000;
    const docs = createInMemoryDocumentDatabase({ now: () => now++ });
    const meteringJournal = new ExecutionMeteringJournal({ docs, now: () => now++ });
    const store = new CorrelationRollupStore({
      docs,
      meteringJournal,
      now: () => now++,
    });

    const correlationId = 'corr-sdk-next';

    // Project A: 2 runs (1 succeeded, 1 running -> later updated to succeeded)
    await store.recordRunLink({
      correlationId,
      tenantId: 'tenant-1',
      projectId: 'proj-a',
      runId: 'run-a-1',
      workflowId: 'wf-migrate',
      status: 'running',
      startedAt: '2026-12-26T01:00:00.000Z',
    });
    // Upsert update on same (tenantId, correlationId, runId)
    await store.recordRunLink({
      correlationId,
      tenantId: 'tenant-1',
      projectId: 'proj-a',
      runId: 'run-a-1',
      workflowId: 'wf-migrate',
      status: 'succeeded',
      summary: 'Upgraded @kb-labs/sdk',
      startedAt: '2026-12-26T01:00:00.000Z',
      finishedAt: '2026-12-26T01:02:00.000Z',
    });
    await store.recordRunLink({
      correlationId,
      tenantId: 'tenant-1',
      projectId: 'proj-a',
      runId: 'run-a-2',
      workflowId: 'wf-verify',
      status: 'waiting_approval',
      costUsd: 0.15,
      tokensUsed: 300,
      nodeActiveSeconds: 12,
      startedAt: '2026-12-26T01:01:00.000Z',
    });

    // Project B: 1 failed run sharing the exact same correlationId
    await store.recordRunLink({
      correlationId,
      tenantId: 'tenant-1',
      projectId: 'proj-b',
      runId: 'run-b-secret',
      workflowId: 'wf-migrate',
      status: 'failed',
      summary: 'Breaking call site in secret project B',
      costUsd: 9.5,
      tokensUsed: 50_000,
      nodeActiveSeconds: 600,
      startedAt: '2026-12-26T00:59:00.000Z',
      finishedAt: '2026-12-26T01:05:00.000Z',
    });

    // Other tenant sharing same correlationId and project name
    await store.recordRunLink({
      correlationId,
      tenantId: 'tenant-2',
      projectId: 'proj-a',
      runId: 'run-other-tenant',
      workflowId: 'wf-migrate',
      status: 'failed',
      costUsd: 100,
      tokensUsed: 999_999,
      nodeActiveSeconds: 9999,
      startedAt: '2026-12-26T00:50:00.000Z',
    });

    // Metering journal events for run-a-1 (authorized for proj-a reader)
    await meteringJournal.recordEvent({
      idempotencyKey: 'm-a-1-tokens',
      tenantId: 'tenant-1',
      projectId: 'proj-a',
      kind: 'llm-tokens',
      quantity: 1200,
      taskId: 'run-a-1',
      metadata: { costUsd: 0.25 },
    });
    await meteringJournal.recordEvent({
      idempotencyKey: 'm-a-1-compute',
      tenantId: 'tenant-1',
      projectId: 'proj-a',
      kind: 'node-active-seconds',
      quantity: 30,
      metadata: { runId: 'run-a-1', costUsd: 0.1 },
    });

    // Metering journal events for proj-b (must NOT leak to proj-a-only reader)
    await meteringJournal.recordEvent({
      idempotencyKey: 'm-b-1-tokens',
      tenantId: 'tenant-1',
      projectId: 'proj-b',
      kind: 'llm-tokens',
      quantity: 80_000,
      taskId: 'run-b-secret',
      metadata: { costUsd: 12.0 },
    });

    // Restricted caller: allowed only proj-a
    const restricted = await store.getRollup({
      tenantId: 'tenant-1',
      correlationId,
      allowedProjectIds: new Set(['proj-a']),
    });

    expect(restricted).toEqual({
      correlationId,
      tenantId: 'tenant-1',
      totalRuns: 2,
      succeeded: 1,
      failed: 0,
      running: 0,
      waitingApproval: 1,
      totalTokens: 1500, // 1200 (journal for run-a-1) + 300 (link for run-a-2)
      totalNodeActiveSeconds: 42, // 30 (journal) + 12 (link)
      totalCostUsd: 0.5, // 0.25 + 0.1 + 0.15
      runs: [
        expect.objectContaining({ runId: 'run-a-1', projectId: 'proj-a', status: 'succeeded' }),
        expect.objectContaining({ runId: 'run-a-2', projectId: 'proj-a', status: 'waiting_approval' }),
      ],
    });
    const serialized = JSON.stringify(restricted);
    expect(serialized).not.toContain('proj-b');
    expect(serialized).not.toContain('run-b-secret');
    expect(serialized).not.toContain('run-other-tenant');
    expect(serialized).not.toContain('hidden');
    expect(serialized).not.toContain('redacted');

    // Full-access caller: allowed proj-a and proj-b
    const full = await store.getRollup({
      tenantId: 'tenant-1',
      correlationId,
      allowedProjectIds: new Set(['proj-a', 'proj-b']),
    });

    expect(full.totalRuns).toBe(3);
    expect(full.succeeded).toBe(1);
    expect(full.failed).toBe(1);
    expect(full.waitingApproval).toBe(1);
    expect(full.totalTokens).toBe(81_500); // 1200 + 300 + 80000 (journal supersedes link tokensUsed for run-b-secret)
    expect(full.totalNodeActiveSeconds).toBe(642); // 30 + 12 + 600 (link fallback for run-b-secret)
    expect(full.totalCostUsd).toBe(12.5); // 0.25 + 0.1 + 0.15 + 12.0 (journal supersedes link costUsd for run-b-secret)
    expect(full.runs.map((r) => r.runId)).toEqual(['run-b-secret', 'run-a-1', 'run-a-2']);

    // Empty allowedProjectIds returns completely empty rollup
    const none = await store.getRollup({
      tenantId: 'tenant-1',
      correlationId,
      allowedProjectIds: new Set(),
    });
    expect(none).toEqual({
      correlationId,
      tenantId: 'tenant-1',
      totalRuns: 0,
      succeeded: 0,
      failed: 0,
      running: 0,
      waitingApproval: 0,
      totalTokens: 0,
      totalNodeActiveSeconds: 0,
      totalCostUsd: 0,
      runs: [],
    });
  });
});
