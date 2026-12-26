/**
 * RBAC-filtered `correlationId` rollup store backed by `IDocumentDatabase` and
 * optional `ExecutionMeteringJournal` (ADR-0069; `S-432.2`, `S-435.4–.5`).
 *
 * Strictly enforces tenant + `allowedProjectIds` isolation with zero leakage
 * of unauthorized project existence, counts, identifiers, or metered spend.
 */

import type { BaseDocument, IDocumentDatabase } from '@kb-labs/core-platform/adapters';
import type { ExecutionMeteringJournal, MeteringEvent } from './metering-journal.js';

export const CORRELATION_RUNS_COLLECTION = 'async_correlation_runs';

export type CorrelationRunStatus =
  | 'queued'
  | 'running'
  | 'waiting_approval'
  | 'waiting_event'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

export interface RecordRunLinkInput {
  readonly correlationId: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly runId: string;
  readonly workflowId: string;
  readonly status: CorrelationRunStatus;
  readonly summary?: string;
  readonly costUsd?: number;
  readonly tokensUsed?: number;
  readonly nodeActiveSeconds?: number;
  readonly startedAt: string;
  readonly finishedAt?: string;
}

export interface CorrelationRunLink {
  readonly correlationId: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly runId: string;
  readonly workflowId: string;
  readonly status: CorrelationRunStatus;
  readonly summary?: string;
  readonly costUsd?: number;
  readonly tokensUsed?: number;
  readonly nodeActiveSeconds?: number;
  readonly startedAt: string;
  readonly finishedAt?: string;
}

export interface GetCorrelationRollupInput {
  readonly tenantId: string;
  readonly correlationId: string;
  readonly allowedProjectIds: ReadonlySet<string>;
}

export interface ListCorrelationRollupsInput {
  readonly tenantId: string;
  readonly allowedProjectIds: ReadonlySet<string>;
  readonly limit?: number;
}

export interface CorrelationRollup {
  readonly correlationId: string;
  readonly tenantId: string;
  readonly totalRuns: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly running: number;
  readonly waitingApproval: number;
  readonly totalTokens: number;
  readonly totalNodeActiveSeconds: number;
  readonly totalCostUsd: number;
  readonly runs: readonly CorrelationRunLink[];
}

export interface CorrelationRollupStoreOptions {
  readonly docs: IDocumentDatabase;
  readonly meteringJournal?: ExecutionMeteringJournal;
  readonly now?: () => number;
}

interface CorrelationRunDoc extends BaseDocument {
  linkKey: string;
  correlationId: string;
  tenantId: string;
  projectId: string;
  runId: string;
  workflowId: string;
  status: CorrelationRunStatus;
  summary?: string;
  costUsd?: number;
  tokensUsed?: number;
  nodeActiveSeconds?: number;
  startedAt: string;
  finishedAt?: string;
  recordedAtMs: number;
}

interface RunMeterAccumulator {
  tokens: number;
  hasTokens: boolean;
  nodeActiveSeconds: number;
  hasNodeActiveSeconds: boolean;
  costUsd: number;
  hasCostUsd: boolean;
}

function assertNonEmpty(value: string, fieldName: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${fieldName} must be a non-empty string`);
  }
  return value.trim();
}

function buildLinkKey(tenantId: string, correlationId: string, runId: string): string {
  return JSON.stringify([tenantId, correlationId, runId]);
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function docToRunLink(doc: CorrelationRunDoc): CorrelationRunLink {
  return {
    correlationId: doc.correlationId,
    tenantId: doc.tenantId,
    projectId: doc.projectId,
    runId: doc.runId,
    workflowId: doc.workflowId,
    status: doc.status,
    ...(doc.summary !== undefined ? { summary: doc.summary } : {}),
    ...(doc.costUsd !== undefined ? { costUsd: doc.costUsd } : {}),
    ...(doc.tokensUsed !== undefined ? { tokensUsed: doc.tokensUsed } : {}),
    ...(doc.nodeActiveSeconds !== undefined ? { nodeActiveSeconds: doc.nodeActiveSeconds } : {}),
    startedAt: doc.startedAt,
    ...(doc.finishedAt !== undefined ? { finishedAt: doc.finishedAt } : {}),
  };
}

function compareByStartedAt(a: CorrelationRunLink, b: CorrelationRunLink): number {
  const ta = Date.parse(a.startedAt);
  const tb = Date.parse(b.startedAt);
  if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) {
    return ta - tb;
  }
  const isoCmp = a.startedAt.localeCompare(b.startedAt);
  if (isoCmp !== 0) {
    return isoCmp;
  }
  return a.runId.localeCompare(b.runId);
}

function compareTimestampDesc(a: string, b: string): number {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) {
    return tb - ta;
  }
  return b.localeCompare(a);
}

function extractRunIdFromEvent(event: MeteringEvent, runIds: ReadonlySet<string>): string | null {
  if (event.taskId !== undefined && runIds.has(event.taskId)) {
    return event.taskId;
  }
  const metaRunId = event.metadata?.runId;
  if (typeof metaRunId === 'string' && runIds.has(metaRunId)) {
    return metaRunId;
  }
  return null;
}

function accumulateMeteringEvent(acc: RunMeterAccumulator, event: MeteringEvent): void {
  if (event.kind === 'llm-tokens') {
    acc.tokens += event.quantity;
    acc.hasTokens = true;
  } else if (event.kind === 'node-active-seconds') {
    acc.nodeActiveSeconds += event.quantity;
    acc.hasNodeActiveSeconds = true;
  }
  const metaCost = event.metadata?.costUsd;
  if (typeof metaCost === 'number' && Number.isFinite(metaCost) && metaCost >= 0) {
    acc.costUsd += metaCost;
    acc.hasCostUsd = true;
  }
}

export class CorrelationRollupStore {
  private readonly docs: IDocumentDatabase;
  private readonly meteringJournal?: ExecutionMeteringJournal;
  private readonly now: () => number;
  private initialised: Promise<void> | null = null;
  private lockChain: Promise<void> = Promise.resolve();

  constructor(options: CorrelationRollupStoreOptions) {
    this.docs = options.docs;
    this.meteringJournal = options.meteringJournal;
    this.now = options.now ?? Date.now;
  }

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.lockChain;
    let release!: () => void;
    this.lockChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async ensureSchema(): Promise<void> {
    if (!this.initialised) {
      this.initialised = this.docs.ensureCollection(CORRELATION_RUNS_COLLECTION, {
        indexes: [
          { path: 'linkKey', unique: true },
          { path: ['tenantId', 'correlationId'] },
          { path: ['tenantId', 'projectId'] },
        ],
      });
    }
    await this.initialised;
  }

  async recordRunLink(input: RecordRunLinkInput): Promise<CorrelationRunLink> {
    await this.ensureSchema();
    const correlationId = assertNonEmpty(input.correlationId, 'correlationId');
    const tenantId = assertNonEmpty(input.tenantId, 'tenantId');
    const projectId = assertNonEmpty(input.projectId, 'projectId');
    const runId = assertNonEmpty(input.runId, 'runId');
    const workflowId = assertNonEmpty(input.workflowId, 'workflowId');
    const startedAt = assertNonEmpty(input.startedAt, 'startedAt');
    const linkKey = buildLinkKey(tenantId, correlationId, runId);
    const ts = this.now();

    return this.withLock(async () => {
      const [existing] = await this.docs.find<CorrelationRunDoc>(
        CORRELATION_RUNS_COLLECTION,
        { linkKey: { $eq: linkKey } },
        { limit: 1 },
      );

      if (!existing) {
        const inserted = await this.docs.insertOne<CorrelationRunDoc>(CORRELATION_RUNS_COLLECTION, {
          linkKey,
          correlationId,
          tenantId,
          projectId,
          runId,
          workflowId,
          status: input.status,
          ...(input.summary !== undefined ? { summary: input.summary } : {}),
          ...(input.costUsd !== undefined ? { costUsd: input.costUsd } : {}),
          ...(input.tokensUsed !== undefined ? { tokensUsed: input.tokensUsed } : {}),
          ...(input.nodeActiveSeconds !== undefined
            ? { nodeActiveSeconds: input.nodeActiveSeconds }
            : {}),
          startedAt,
          ...(input.finishedAt !== undefined ? { finishedAt: input.finishedAt } : {}),
          recordedAtMs: ts,
        });
        return docToRunLink(inserted);
      }

      const patch: Partial<CorrelationRunDoc> = {
        projectId,
        workflowId,
        status: input.status,
        startedAt,
        recordedAtMs: ts,
      };
      if (input.summary !== undefined) {
        patch.summary = input.summary;
      }
      if (input.costUsd !== undefined) {
        patch.costUsd = input.costUsd;
      }
      if (input.tokensUsed !== undefined) {
        patch.tokensUsed = input.tokensUsed;
      }
      if (input.nodeActiveSeconds !== undefined) {
        patch.nodeActiveSeconds = input.nodeActiveSeconds;
      }
      if (input.finishedAt !== undefined) {
        patch.finishedAt = input.finishedAt;
      }

      const updated = await this.docs.updateOne<CorrelationRunDoc>(
        CORRELATION_RUNS_COLLECTION,
        { linkKey: { $eq: linkKey } },
        { $set: patch },
      );
      if (!updated) {
        throw new Error(`Failed to update correlation run link "${linkKey}"`);
      }
      return docToRunLink(updated);
    });
  }

  async getRollup(input: GetCorrelationRollupInput): Promise<CorrelationRollup> {
    await this.ensureSchema();
    const tenantId = assertNonEmpty(input.tenantId, 'tenantId');
    const correlationId = assertNonEmpty(input.correlationId, 'correlationId');

    if (input.allowedProjectIds.size === 0) {
      return {
        correlationId,
        tenantId,
        totalRuns: 0,
        succeeded: 0,
        failed: 0,
        running: 0,
        waitingApproval: 0,
        totalTokens: 0,
        totalNodeActiveSeconds: 0,
        totalCostUsd: 0,
        runs: [],
      };
    }

    const allowedList = [...input.allowedProjectIds];
    const docs = await this.docs.find<CorrelationRunDoc>(CORRELATION_RUNS_COLLECTION, {
      $and: [
        { tenantId: { $eq: tenantId } },
        { correlationId: { $eq: correlationId } },
        { projectId: { $in: allowedList } },
      ],
    });

    return this.buildRollup(tenantId, correlationId, input.allowedProjectIds, docs);
  }

  async listRollups(input: ListCorrelationRollupsInput): Promise<CorrelationRollup[]> {
    await this.ensureSchema();
    const tenantId = assertNonEmpty(input.tenantId, 'tenantId');

    if (input.allowedProjectIds.size === 0) {
      return [];
    }

    const limit = input.limit ?? 20;
    if (limit <= 0) {
      return [];
    }

    const allowedList = [...input.allowedProjectIds];
    const docs = await this.docs.find<CorrelationRunDoc>(CORRELATION_RUNS_COLLECTION, {
      $and: [
        { tenantId: { $eq: tenantId } },
        { projectId: { $in: allowedList } },
      ],
    });

    // Defense-in-depth RBAC filter: never group or expose runs from unauthorized tenants or projects.
    const grouped = new Map<string, { docs: CorrelationRunDoc[]; latestStartedAt: string }>();
    for (const doc of docs) {
      if (doc.tenantId !== tenantId || !input.allowedProjectIds.has(doc.projectId)) {
        continue;
      }
      let group = grouped.get(doc.correlationId);
      if (!group) {
        group = { docs: [], latestStartedAt: doc.startedAt };
        grouped.set(doc.correlationId, group);
      } else if (compareTimestampDesc(doc.startedAt, group.latestStartedAt) < 0) {
        group.latestStartedAt = doc.startedAt;
      }
      group.docs.push(doc);
    }

    const topGroups = [...grouped.entries()]
      .sort((a, b) => {
        const tsCmp = compareTimestampDesc(a[1].latestStartedAt, b[1].latestStartedAt);
        return tsCmp !== 0 ? tsCmp : a[0].localeCompare(b[0]);
      })
      .slice(0, limit);

    const projectEventsCache = new Map<string, MeteringEvent[]>();
    const rollups: CorrelationRollup[] = [];
    for (const [correlationId, group] of topGroups) {
      rollups.push(
        await this.buildRollup(
          tenantId,
          correlationId,
          input.allowedProjectIds,
          group.docs,
          projectEventsCache,
        ),
      );
    }
    return rollups;
  }

  private async buildRollup(
    tenantId: string,
    correlationId: string,
    allowedProjectIds: ReadonlySet<string>,
    docs: readonly CorrelationRunDoc[],
    projectEventsCache?: Map<string, MeteringEvent[]>,
  ): Promise<CorrelationRollup> {
    // Defense-in-depth RBAC filter: never include runs from unauthorized tenants or projects.
    const allowedRuns = docs
      .filter((doc) => doc.tenantId === tenantId && allowedProjectIds.has(doc.projectId))
      .map(docToRunLink)
      .sort(compareByStartedAt);

    let succeeded = 0;
    let failed = 0;
    let running = 0;
    let waitingApproval = 0;
    const runIdsByProject = new Map<string, Set<string>>();

    for (const run of allowedRuns) {
      if (run.status === 'succeeded') {
        succeeded += 1;
      } else if (run.status === 'failed') {
        failed += 1;
      } else if (run.status === 'running') {
        running += 1;
      } else if (run.status === 'waiting_approval') {
        waitingApproval += 1;
      }

      let projectRuns = runIdsByProject.get(run.projectId);
      if (!projectRuns) {
        projectRuns = new Set<string>();
        runIdsByProject.set(run.projectId, projectRuns);
      }
      projectRuns.add(run.runId);
    }

    // Collect metering strictly from authorized projects that participate in this caller's view.
    const journalByRunId = new Map<string, RunMeterAccumulator>();
    let correlationLevelTokens = 0;
    let correlationLevelNodeActiveSeconds = 0;
    let correlationLevelCostUsd = 0;

    if (this.meteringJournal) {
      for (const [projectId, projectRunIds] of runIdsByProject) {
        if (!allowedProjectIds.has(projectId)) {
          continue;
        }
        let events = projectEventsCache?.get(projectId);
        if (!events) {
          events = await this.meteringJournal.listProjectEvents({
            tenantId,
            projectId,
          });
          projectEventsCache?.set(projectId, events);
        }
        for (const event of events) {
          if (event.tenantId !== tenantId || !allowedProjectIds.has(event.projectId)) {
            continue;
          }
          const matchedRunId = extractRunIdFromEvent(event, projectRunIds);
          if (matchedRunId !== null) {
            let acc = journalByRunId.get(matchedRunId);
            if (!acc) {
              acc = {
                tokens: 0,
                hasTokens: false,
                nodeActiveSeconds: 0,
                hasNodeActiveSeconds: false,
                costUsd: 0,
                hasCostUsd: false,
              };
              journalByRunId.set(matchedRunId, acc);
            }
            accumulateMeteringEvent(acc, event);
          } else if (event.metadata?.correlationId === correlationId) {
            if (event.kind === 'llm-tokens') {
              correlationLevelTokens += event.quantity;
            } else if (event.kind === 'node-active-seconds') {
              correlationLevelNodeActiveSeconds += event.quantity;
            }
            const metaCost = event.metadata?.costUsd;
            if (typeof metaCost === 'number' && Number.isFinite(metaCost) && metaCost >= 0) {
              correlationLevelCostUsd += metaCost;
            }
          }
        }
      }
    }

    let totalTokens = correlationLevelTokens;
    let totalNodeActiveSeconds = correlationLevelNodeActiveSeconds;
    let totalCostUsd = correlationLevelCostUsd;

    for (const run of allowedRuns) {
      const meter = journalByRunId.get(run.runId);
      totalTokens += meter?.hasTokens ? meter.tokens : (run.tokensUsed ?? 0);
      totalNodeActiveSeconds += meter?.hasNodeActiveSeconds
        ? meter.nodeActiveSeconds
        : (run.nodeActiveSeconds ?? 0);
      totalCostUsd += meter?.hasCostUsd ? meter.costUsd : (run.costUsd ?? 0);
    }

    return {
      correlationId,
      tenantId,
      totalRuns: allowedRuns.length,
      succeeded,
      failed,
      running,
      waitingApproval,
      totalTokens,
      totalNodeActiveSeconds,
      totalCostUsd: roundUsd(totalCostUsd),
      runs: allowedRuns,
    };
  }
}
