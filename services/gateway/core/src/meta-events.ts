/**
 * Internal platform meta-event emitters and missed-schedule watchdog helper
 * backed by `EventInboxStore` (ADR-0069; `S-434.1`, `S-434.3`, `S-434.4`).
 */

import type { PlatformEvent } from '@kb-labs/gateway-contracts';
import type { EventInboxStore, IngestEventResult } from './event-inbox-store.js';
import type { MeterKind } from './metering-journal.js';

export interface PlatformMetaEventEmitterOptions {
  readonly inbox: EventInboxStore;
  readonly now?: () => Date;
}

export type MetaEventEmitResult = IngestEventResult & {
  readonly deliveryId: string;
};

interface MetaEventTraceFields {
  readonly correlationId?: string;
  readonly causationId?: string;
  readonly causationDepth?: number;
  readonly occurredAt?: string;
}

export interface WorkflowRunCompletedInput extends MetaEventTraceFields {
  readonly tenantId: string;
  readonly projectId: string;
  readonly runId: string;
  readonly workflowId: string;
  readonly status?: string;
  readonly outputs?: Record<string, unknown>;
  readonly durationMs: number;
}

export interface WorkflowRunFailedInput extends MetaEventTraceFields {
  readonly tenantId: string;
  readonly projectId: string;
  readonly runId: string;
  readonly workflowId: string;
  readonly errorCode: string;
  readonly errorMessage: string;
  readonly failedStepId?: string;
  readonly durationMs?: number;
}

export interface WorkflowApprovalRequestedInput extends MetaEventTraceFields {
  readonly tenantId: string;
  readonly projectId: string;
  readonly approvalId: string;
  readonly runId: string;
  readonly stepId: string;
  readonly title: string;
  readonly workflowId?: string;
}

export interface BudgetThresholdReachedInput extends MetaEventTraceFields {
  readonly tenantId: string;
  readonly projectId: string;
  readonly periodKey: string;
  readonly thresholdPct: number;
  readonly currentUsage: number;
  readonly limit: number;
  readonly meterKind: MeterKind | 'cost-usd' | (string & {});
}

export interface ScheduleMissedInput extends MetaEventTraceFields {
  readonly tenantId: string;
  readonly projectId: string;
  readonly scheduleId: string;
  readonly expectedRunAtIso: string;
  readonly overdueMs: number;
  readonly lastRunAtIso?: string | null;
  readonly gracePeriodMs?: number;
  readonly workflowId?: string;
}

export interface ActiveScheduleCheck {
  readonly scheduleId: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly expectedRunAtMs: number;
  readonly lastRunAtMs: number | null | undefined;
  readonly gracePeriodMs: number;
  readonly workflowId?: string;
}

export interface MissedScheduleDetection {
  readonly scheduleId: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly expectedRunAtMs: number;
  readonly expectedRunAtIso: string;
  readonly lastRunAtMs: number | null;
  readonly gracePeriodMs: number;
  readonly overdueMs: number;
  readonly workflowId?: string;
}

function assertNonEmpty(value: string, fieldName: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${fieldName} must be a non-empty string`);
  }
  return value.trim();
}

export class PlatformMetaEventEmitter {
  private readonly inbox: EventInboxStore;
  private readonly now: () => Date;

  constructor(options: PlatformMetaEventEmitterOptions) {
    this.inbox = options.inbox;
    this.now = options.now ?? (() => new Date());
  }

  private async emit(params: {
    readonly type: string;
    readonly source: 'workflow' | 'metering';
    readonly deliveryId: string;
    readonly tenantId: string;
    readonly projectId: string;
    readonly subject?: string;
    readonly occurredAt?: string;
    readonly correlationId?: string;
    readonly causationId?: string;
    readonly causationDepth?: number;
    readonly data: Record<string, unknown>;
  }): Promise<MetaEventEmitResult> {
    const event: PlatformEvent = {
      id: params.deliveryId,
      type: params.type,
      source: params.source,
      ...(params.subject !== undefined ? { subject: params.subject } : {}),
      occurredAt: params.occurredAt ?? this.now().toISOString(),
      tenantId: assertNonEmpty(params.tenantId, 'tenantId'),
      projectId: assertNonEmpty(params.projectId, 'projectId'),
      ...(params.correlationId !== undefined ? { correlationId: params.correlationId } : {}),
      ...(params.causationId !== undefined ? { causationId: params.causationId } : {}),
      ...(params.causationDepth !== undefined ? { causationDepth: params.causationDepth } : {}),
      data: params.data,
    };

    const result = await this.inbox.ingestEvent({
      event,
      dedupKey: params.deliveryId,
    });

    return {
      ...result,
      deliveryId: params.deliveryId,
    };
  }

  async emitWorkflowRunCompleted(input: WorkflowRunCompletedInput): Promise<MetaEventEmitResult> {
    const runId = assertNonEmpty(input.runId, 'runId');
    const workflowId = assertNonEmpty(input.workflowId, 'workflowId');
    const tenantId = assertNonEmpty(input.tenantId, 'tenantId');
    const projectId = assertNonEmpty(input.projectId, 'projectId');
    const status = input.status ?? 'completed';
    const deliveryId = `wf-run:${runId}:completed`;

    return this.emit({
      type: 'workflow.run.completed',
      source: 'workflow',
      deliveryId,
      tenantId,
      projectId,
      subject: runId,
      occurredAt: input.occurredAt,
      correlationId: input.correlationId,
      causationId: input.causationId,
      causationDepth: input.causationDepth,
      data: {
        runId,
        workflowId,
        projectId,
        tenantId,
        status,
        ...(input.outputs !== undefined ? { outputs: input.outputs } : {}),
        durationMs: input.durationMs,
        ...(input.correlationId !== undefined ? { correlationId: input.correlationId } : {}),
      },
    });
  }

  async emitWorkflowRunFailed(input: WorkflowRunFailedInput): Promise<MetaEventEmitResult> {
    const runId = assertNonEmpty(input.runId, 'runId');
    const workflowId = assertNonEmpty(input.workflowId, 'workflowId');
    const tenantId = assertNonEmpty(input.tenantId, 'tenantId');
    const projectId = assertNonEmpty(input.projectId, 'projectId');
    const deliveryId = `wf-run:${runId}:failed`;

    return this.emit({
      type: 'workflow.run.failed',
      source: 'workflow',
      deliveryId,
      tenantId,
      projectId,
      subject: runId,
      occurredAt: input.occurredAt,
      correlationId: input.correlationId,
      causationId: input.causationId,
      causationDepth: input.causationDepth,
      data: {
        runId,
        workflowId,
        projectId,
        tenantId,
        errorCode: input.errorCode,
        errorMessage: input.errorMessage,
        ...(input.failedStepId !== undefined ? { failedStepId: input.failedStepId } : {}),
        ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
        ...(input.correlationId !== undefined ? { correlationId: input.correlationId } : {}),
      },
    });
  }

  async emitWorkflowApprovalRequested(
    input: WorkflowApprovalRequestedInput,
  ): Promise<MetaEventEmitResult> {
    const approvalId = assertNonEmpty(input.approvalId, 'approvalId');
    const runId = assertNonEmpty(input.runId, 'runId');
    const stepId = assertNonEmpty(input.stepId, 'stepId');
    const tenantId = assertNonEmpty(input.tenantId, 'tenantId');
    const projectId = assertNonEmpty(input.projectId, 'projectId');
    const deliveryId = `wf-approval:${approvalId}:requested`;

    return this.emit({
      type: 'workflow.approval.requested',
      source: 'workflow',
      deliveryId,
      tenantId,
      projectId,
      subject: approvalId,
      occurredAt: input.occurredAt,
      correlationId: input.correlationId,
      causationId: input.causationId,
      causationDepth: input.causationDepth,
      data: {
        approvalId,
        runId,
        stepId,
        title: input.title,
        projectId,
        tenantId,
        ...(input.workflowId !== undefined ? { workflowId: input.workflowId } : {}),
        ...(input.correlationId !== undefined ? { correlationId: input.correlationId } : {}),
      },
    });
  }

  async emitBudgetThresholdReached(
    input: BudgetThresholdReachedInput,
  ): Promise<MetaEventEmitResult> {
    const tenantId = assertNonEmpty(input.tenantId, 'tenantId');
    const projectId = assertNonEmpty(input.projectId, 'projectId');
    const periodKey = assertNonEmpty(input.periodKey, 'periodKey');
    const deliveryId = `budget:${projectId}:${periodKey}:${input.thresholdPct}`;

    return this.emit({
      type: 'metering.budget.threshold_reached',
      source: 'metering',
      deliveryId,
      tenantId,
      projectId,
      subject: projectId,
      occurredAt: input.occurredAt,
      correlationId: input.correlationId,
      causationId: input.causationId,
      causationDepth: input.causationDepth,
      data: {
        tenantId,
        projectId,
        periodKey,
        thresholdPct: input.thresholdPct,
        currentUsage: input.currentUsage,
        limit: input.limit,
        meterKind: input.meterKind,
        ...(input.correlationId !== undefined ? { correlationId: input.correlationId } : {}),
      },
    });
  }

  async emitScheduleMissed(input: ScheduleMissedInput): Promise<MetaEventEmitResult> {
    const tenantId = assertNonEmpty(input.tenantId, 'tenantId');
    const projectId = assertNonEmpty(input.projectId, 'projectId');
    const scheduleId = assertNonEmpty(input.scheduleId, 'scheduleId');
    const expectedRunAtIso = assertNonEmpty(input.expectedRunAtIso, 'expectedRunAtIso');
    const deliveryId = `schedule-missed:${scheduleId}:${expectedRunAtIso}`;

    return this.emit({
      type: 'workflow.schedule.missed',
      source: 'workflow',
      deliveryId,
      tenantId,
      projectId,
      subject: scheduleId,
      occurredAt: input.occurredAt,
      correlationId: input.correlationId,
      causationId: input.causationId,
      causationDepth: input.causationDepth,
      data: {
        tenantId,
        projectId,
        scheduleId,
        expectedRunAtIso,
        overdueMs: input.overdueMs,
        ...(input.lastRunAtIso !== undefined ? { lastRunAtIso: input.lastRunAtIso } : {}),
        ...(input.gracePeriodMs !== undefined ? { gracePeriodMs: input.gracePeriodMs } : {}),
        ...(input.workflowId !== undefined ? { workflowId: input.workflowId } : {}),
        ...(input.correlationId !== undefined ? { correlationId: input.correlationId } : {}),
      },
    });
  }
}

/**
 * Pure watchdog helper identifying active schedules whose expected tick has
 * elapsed past `gracePeriodMs` without any run recorded at or after the tick
 * (ADR-0069; `S-434.4`).
 */
export function detectMissedSchedules(
  schedules: readonly ActiveScheduleCheck[],
  nowMs: number,
): MissedScheduleDetection[] {
  const missed: MissedScheduleDetection[] = [];

  for (const schedule of schedules) {
    if (!Number.isFinite(nowMs) || !Number.isFinite(schedule.expectedRunAtMs)) {
      continue;
    }
    const elapsedMs = nowMs - schedule.expectedRunAtMs;
    const hasRunForTick =
      schedule.lastRunAtMs != null &&
      Number.isFinite(schedule.lastRunAtMs) &&
      schedule.lastRunAtMs >= schedule.expectedRunAtMs;

    if (elapsedMs > schedule.gracePeriodMs && !hasRunForTick) {
      missed.push({
        scheduleId: schedule.scheduleId,
        tenantId: schedule.tenantId,
        projectId: schedule.projectId,
        expectedRunAtMs: schedule.expectedRunAtMs,
        expectedRunAtIso: new Date(schedule.expectedRunAtMs).toISOString(),
        lastRunAtMs: schedule.lastRunAtMs ?? null,
        gracePeriodMs: schedule.gracePeriodMs,
        overdueMs: elapsedMs,
        ...(schedule.workflowId !== undefined ? { workflowId: schedule.workflowId } : {}),
      });
    }
  }

  return missed;
}
