import type { BaseDocument, DocumentFilter, IDocumentDatabase } from '@kb-labs/core-platform'

const COLLECTION = 'workflow_wait_events'
const DEFAULT_SETTLING_LEASE_MS = 30_000

export type WaitEventStatus = 'waiting' | 'settling' | 'matched' | 'timed_out' | 'cancelled'
export type WaitEventOnTimeout = 'fail' | 'continue'
export type WaitEventPendingOutcome = 'matched' | 'timed_out'

export interface WaitEventOutput {
  matched: boolean
  timedOut: boolean
  eventId?: string
  eventType?: string
  payload?: Record<string, unknown>
  matchedAt?: string
}

export interface WaitEventRecord {
  id: string
  tenantId: string
  projectId: string
  runId: string
  stepId: string
  eventType: string
  correlationKey: string
  matchFilter?: Record<string, unknown>
  status: WaitEventStatus
  timeoutAtMs: number
  onTimeout: WaitEventOnTimeout
  createdAt: string
  settledAt?: string
  pendingOutcome?: WaitEventPendingOutcome
  settlingAtMs?: number
  settlingLeaseUntilMs?: number
  matchedEventId?: string
  matchedPayload?: Record<string, unknown>
  revision: number
}

export interface WaitEventCandidate {
  eventId: string
  tenantId: string
  projectId: string
  eventType: string
  correlationKey: string
  payload?: Record<string, unknown>
  receivedAtMs?: number
}

export interface RegisterWaitInput {
  tenantId: string
  projectId: string
  runId: string
  stepId: string
  eventType: string
  correlationKey: string
  matchFilter?: Record<string, unknown>
  timeoutMs: number
  lookbackMs?: number
  onTimeout?: WaitEventOnTimeout
  nowMs?: number
}

export interface RegisterWaitResult {
  record: WaitEventRecord
  resumedImmediately: boolean
  output?: WaitEventOutput
}

export interface ResumedWaitEvent {
  waitId: string
  runId: string
  stepId: string
  revision: number
  output: WaitEventOutput
}

export interface TimedOutWaitEvent {
  waitId: string
  runId: string
  stepId: string
  revision: number
  onTimeout: WaitEventOnTimeout
  output: WaitEventOutput
}

export type ReclaimedWaitEvent =
  | ({ kind: 'matched' } & ResumedWaitEvent)
  | ({ kind: 'timed_out' } & TimedOutWaitEvent)

export interface ListWaitingFilter {
  tenantId?: string
  projectId?: string
  runId?: string
  eventType?: string
  correlationKey?: string
}

interface WaitEventDocument extends BaseDocument {
  tenantId: string
  projectId: string
  runId: string
  stepId: string
  eventType: string
  correlationKey: string
  matchFilter?: Record<string, unknown>
  status: WaitEventStatus
  timeoutAtMs: number
  onTimeout: WaitEventOnTimeout
  createdAtIso: string
  settledAt?: string
  pendingOutcome?: WaitEventPendingOutcome
  settlingAtMs?: number
  settlingLeaseUntilMs?: number
  matchedEventId?: string
  matchedPayload?: Record<string, unknown>
  revision: number
}

function readDotPath(source: Record<string, unknown> | undefined, path: string): unknown {
  if (!source) {
    return undefined
  }
  let current: unknown = source
  for (const segment of path.split('.')) {
    if (
      current === null
      || current === undefined
      || typeof current !== 'object'
      || !Object.prototype.hasOwnProperty.call(current, segment)
    ) {
      return undefined
    }
    current = (current as Record<string, unknown>)[segment]
  }
  return current
}

/**
 * Matches a wait filter against an event payload.
 * Supports dot-path lookup (e.g. "check_suite.conclusion"), primitive equality,
 * and array membership (when the filter value is an array).
 */
export function matchesWaitFilter(
  payload: Record<string, unknown> | undefined,
  filter?: Record<string, unknown>,
): boolean {
  if (!filter) {
    return true
  }
  for (const [path, expected] of Object.entries(filter)) {
    const actual = readDotPath(payload, path)
    if (Array.isArray(expected)) {
      if (!expected.includes(actual)) {
        return false
      }
      continue
    }
    if (actual !== expected) {
      return false
    }
  }
  return true
}

/**
 * Durable store for `builtin:wait-event` suspensions (ADR-0069).
 *
 * Uses per-wait in-process mutex serialization combined with a persisted
 * `revision` CAS condition on `IDocumentDatabase.updateOne` so concurrent
 * `deliverEvent`, `sweepTimeouts`, and `cancelRunWaits` settle each wait
 * atomically at most once.
 */
export class WaitEventStore {
  private collectionReady: Promise<void> | undefined
  private readonly waitLocks = new Map<string, Promise<void>>()

  constructor(private readonly database: IDocumentDatabase) {}

  private ready(): Promise<void> {
    this.collectionReady ??= this.database
      .ensureCollection(COLLECTION, {
        indexes: [
          { path: ['tenantId', 'projectId', 'eventType', 'correlationKey', 'status'] },
          { path: ['status', 'timeoutAtMs'] },
          { path: ['status', 'settlingLeaseUntilMs'] },
          { path: ['tenantId', 'projectId', 'runId', 'status'] },
        ],
      })
      .catch((error: unknown) => {
        this.collectionReady = undefined
        throw error
      })
    return this.collectionReady
  }

  private async withWaitLock<T>(waitId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.waitLocks.get(waitId) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const chained = previous.then(
      () => current,
      () => current,
    )
    this.waitLocks.set(waitId, chained)
    await previous.catch(() => undefined)
    try {
      return await fn()
    } finally {
      release()
      if (this.waitLocks.get(waitId) === chained) {
        this.waitLocks.delete(waitId)
      }
    }
  }

  private toRecord(doc: WaitEventDocument): WaitEventRecord {
    return {
      id: doc.id,
      tenantId: doc.tenantId,
      projectId: doc.projectId,
      runId: doc.runId,
      stepId: doc.stepId,
      eventType: doc.eventType,
      correlationKey: doc.correlationKey,
      ...(doc.matchFilter !== undefined ? { matchFilter: doc.matchFilter } : {}),
      status: doc.status,
      timeoutAtMs: doc.timeoutAtMs,
      onTimeout: doc.onTimeout,
      createdAt: doc.createdAtIso,
      ...(doc.settledAt !== undefined ? { settledAt: doc.settledAt } : {}),
      ...(doc.pendingOutcome !== undefined ? { pendingOutcome: doc.pendingOutcome } : {}),
      ...(doc.settlingAtMs !== undefined ? { settlingAtMs: doc.settlingAtMs } : {}),
      ...(doc.settlingLeaseUntilMs !== undefined
        ? { settlingLeaseUntilMs: doc.settlingLeaseUntilMs }
        : {}),
      ...(doc.matchedEventId !== undefined ? { matchedEventId: doc.matchedEventId } : {}),
      ...(doc.matchedPayload !== undefined ? { matchedPayload: doc.matchedPayload } : {}),
      revision: doc.revision,
    }
  }

  private findPreArrivalMatch(
    input: RegisterWaitInput,
    nowMs: number,
    preArrivalEvents?: ReadonlyArray<WaitEventCandidate>,
  ): WaitEventCandidate | undefined {
    if (!preArrivalEvents || preArrivalEvents.length === 0) {
      return undefined
    }
    const minReceivedAtMs = input.lookbackMs !== undefined ? nowMs - input.lookbackMs : undefined
    return preArrivalEvents.find((candidate) => {
      if (candidate.tenantId !== input.tenantId) {
        return false
      }
      if (candidate.projectId !== input.projectId) {
        return false
      }
      if (candidate.eventType !== input.eventType) {
        return false
      }
      if (candidate.correlationKey !== input.correlationKey) {
        return false
      }
      if (minReceivedAtMs !== undefined) {
        const receivedAtMs = candidate.receivedAtMs ?? nowMs
        if (receivedAtMs < minReceivedAtMs) {
          return false
        }
      }
      return matchesWaitFilter(candidate.payload, input.matchFilter)
    })
  }

  async registerWait(
    input: RegisterWaitInput,
    preArrivalEvents?: ReadonlyArray<WaitEventCandidate>,
  ): Promise<RegisterWaitResult> {
    await this.ready()
    const nowMs = input.nowMs ?? Date.now()
    const createdAtIso = new Date(nowMs).toISOString()
    const onTimeout: WaitEventOnTimeout = input.onTimeout ?? 'fail'
    const timeoutAtMs = nowMs + input.timeoutMs

    const matchedCandidate = this.findPreArrivalMatch(input, nowMs, preArrivalEvents)
    if (matchedCandidate) {
      const settledAt = createdAtIso
      const doc = await this.database.insertOne<WaitEventDocument>(COLLECTION, {
        tenantId: input.tenantId,
        projectId: input.projectId,
        runId: input.runId,
        stepId: input.stepId,
        eventType: input.eventType,
        correlationKey: input.correlationKey,
        ...(input.matchFilter !== undefined ? { matchFilter: input.matchFilter } : {}),
        status: 'matched',
        timeoutAtMs,
        onTimeout,
        createdAtIso,
        settledAt,
        matchedEventId: matchedCandidate.eventId,
        ...(matchedCandidate.payload !== undefined ? { matchedPayload: matchedCandidate.payload } : {}),
        revision: 1,
      })
      const output: WaitEventOutput = {
        matched: true,
        timedOut: false,
        eventId: matchedCandidate.eventId,
        eventType: matchedCandidate.eventType,
        ...(matchedCandidate.payload !== undefined ? { payload: matchedCandidate.payload } : {}),
        matchedAt: settledAt,
      }
      return {
        record: this.toRecord(doc),
        resumedImmediately: true,
        output,
      }
    }

    const doc = await this.database.insertOne<WaitEventDocument>(COLLECTION, {
      tenantId: input.tenantId,
      projectId: input.projectId,
      runId: input.runId,
      stepId: input.stepId,
      eventType: input.eventType,
      correlationKey: input.correlationKey,
      ...(input.matchFilter !== undefined ? { matchFilter: input.matchFilter } : {}),
      status: 'waiting',
      timeoutAtMs,
      onTimeout,
      createdAtIso,
      revision: 1,
    })

    return {
      record: this.toRecord(doc),
      resumedImmediately: false,
    }
  }

  async deliverEvent(
    candidate: WaitEventCandidate,
    nowMs: number = Date.now(),
    leaseMs: number = DEFAULT_SETTLING_LEASE_MS,
  ): Promise<ResumedWaitEvent[]> {
    await this.ready()
    const waiting = await this.database.find<WaitEventDocument>(COLLECTION, {
      tenantId: candidate.tenantId,
      projectId: candidate.projectId,
      eventType: candidate.eventType,
      correlationKey: candidate.correlationKey,
      status: 'waiting',
    })

    const resumed: ResumedWaitEvent[] = []
    for (const doc of waiting) {
      if (!matchesWaitFilter(candidate.payload, doc.matchFilter)) {
        continue
      }
      const settledAt = new Date(nowMs).toISOString()
      const updated = await this.withWaitLock(doc.id, async () =>
        this.database.updateOne<WaitEventDocument>(
          COLLECTION,
          {
            id: doc.id,
            status: 'waiting',
            revision: doc.revision,
          },
          {
            $set: {
              status: 'settling',
              pendingOutcome: 'matched',
              settlingAtMs: nowMs,
              settlingLeaseUntilMs: nowMs + leaseMs,
              settledAt,
              matchedEventId: candidate.eventId,
              ...(candidate.payload !== undefined ? { matchedPayload: candidate.payload } : {}),
            },
            $inc: { revision: 1 },
          },
        ),
      )
      if (!updated) {
        continue
      }
      resumed.push({
        waitId: updated.id,
        runId: updated.runId,
        stepId: updated.stepId,
        revision: updated.revision,
        output: {
          matched: true,
          timedOut: false,
          eventId: candidate.eventId,
          eventType: candidate.eventType,
          ...(candidate.payload !== undefined ? { payload: candidate.payload } : {}),
          matchedAt: settledAt,
        },
      })
    }
    return resumed
  }

  async sweepTimeouts(
    nowMs: number = Date.now(),
    leaseMs: number = DEFAULT_SETTLING_LEASE_MS,
  ): Promise<TimedOutWaitEvent[]> {
    await this.ready()
    const expired = await this.database.find<WaitEventDocument>(COLLECTION, {
      status: 'waiting',
      timeoutAtMs: { $lte: nowMs },
    })

    const timedOut: TimedOutWaitEvent[] = []
    const settledAt = new Date(nowMs).toISOString()
    for (const doc of expired) {
      const updated = await this.withWaitLock(doc.id, async () =>
        this.database.updateOne<WaitEventDocument>(
          COLLECTION,
          {
            id: doc.id,
            status: 'waiting',
            revision: doc.revision,
          },
          {
            $set: {
              status: 'settling',
              pendingOutcome: 'timed_out',
              settlingAtMs: nowMs,
              settlingLeaseUntilMs: nowMs + leaseMs,
              settledAt,
            },
            $inc: { revision: 1 },
          },
        ),
      )
      if (!updated) {
        continue
      }
      timedOut.push({
        waitId: updated.id,
        runId: updated.runId,
        stepId: updated.stepId,
        revision: updated.revision,
        onTimeout: updated.onTimeout,
        output: {
          matched: false,
          timedOut: true,
        },
      })
    }
    return timedOut
  }

  async confirmSettled(
    waitId: string,
    revision: number,
    nowMs: number = Date.now(),
  ): Promise<WaitEventRecord | null> {
    await this.ready()
    const updated = await this.withWaitLock(waitId, async () => {
      const current = await this.database.findById<WaitEventDocument>(COLLECTION, waitId)
      if (!current || current.status !== 'settling' || current.revision !== revision || !current.pendingOutcome) {
        return null
      }
      const terminalStatus: WaitEventPendingOutcome = current.pendingOutcome
      return this.database.updateOne<WaitEventDocument>(
        COLLECTION,
        {
          id: waitId,
          status: 'settling',
          revision,
        },
        {
          $set: {
            status: terminalStatus,
            settledAt: current.settledAt ?? new Date(nowMs).toISOString(),
          },
          $unset: {
            pendingOutcome: 1,
            settlingAtMs: 1,
            settlingLeaseUntilMs: 1,
          },
          $inc: { revision: 1 },
        },
      )
    })
    return updated ? this.toRecord(updated) : null
  }

  async reclaimStuckSettling(
    nowMs: number = Date.now(),
    leaseMs: number = DEFAULT_SETTLING_LEASE_MS,
  ): Promise<ReclaimedWaitEvent[]> {
    await this.ready()
    const stuck = await this.database.find<WaitEventDocument>(COLLECTION, {
      status: 'settling',
      settlingLeaseUntilMs: { $lte: nowMs },
    })

    const reclaimed: ReclaimedWaitEvent[] = []
    for (const doc of stuck) {
      if (!doc.pendingOutcome) {
        continue
      }
      const updated = await this.withWaitLock(doc.id, async () =>
        this.database.updateOne<WaitEventDocument>(
          COLLECTION,
          {
            id: doc.id,
            status: 'settling',
            revision: doc.revision,
          },
          {
            $set: {
              settlingAtMs: nowMs,
              settlingLeaseUntilMs: nowMs + leaseMs,
            },
            $inc: { revision: 1 },
          },
        ),
      )
      if (!updated || !updated.pendingOutcome) {
        continue
      }
      if (updated.pendingOutcome === 'matched') {
        reclaimed.push({
          kind: 'matched',
          waitId: updated.id,
          runId: updated.runId,
          stepId: updated.stepId,
          revision: updated.revision,
          output: {
            matched: true,
            timedOut: false,
            ...(updated.matchedEventId !== undefined ? { eventId: updated.matchedEventId } : {}),
            eventType: updated.eventType,
            ...(updated.matchedPayload !== undefined ? { payload: updated.matchedPayload } : {}),
            ...(updated.settledAt !== undefined ? { matchedAt: updated.settledAt } : {}),
          },
        })
      } else {
        reclaimed.push({
          kind: 'timed_out',
          waitId: updated.id,
          runId: updated.runId,
          stepId: updated.stepId,
          revision: updated.revision,
          onTimeout: updated.onTimeout,
          output: {
            matched: false,
            timedOut: true,
          },
        })
      }
    }
    return reclaimed
  }

  async cancelRunWaits(
    tenantId: string,
    projectId: string,
    runId: string,
    nowMs: number = Date.now(),
  ): Promise<number> {
    await this.ready()
    const waiting = await this.database.find<WaitEventDocument>(COLLECTION, {
      tenantId,
      projectId,
      runId,
      status: 'waiting',
    })

    let cancelled = 0
    const settledAt = new Date(nowMs).toISOString()
    for (const doc of waiting) {
      const updated = await this.withWaitLock(doc.id, async () =>
        this.database.updateOne<WaitEventDocument>(
          COLLECTION,
          {
            id: doc.id,
            status: 'waiting',
            revision: doc.revision,
          },
          {
            $set: {
              status: 'cancelled',
              settledAt,
            },
            $inc: { revision: 1 },
          },
        ),
      )
      if (updated) {
        cancelled += 1
      }
    }
    return cancelled
  }

  async getWait(waitId: string): Promise<WaitEventRecord | null> {
    await this.ready()
    const doc = await this.database.findById<WaitEventDocument>(COLLECTION, waitId)
    return doc ? this.toRecord(doc) : null
  }

  async listWaiting(filter?: ListWaitingFilter): Promise<WaitEventRecord[]> {
    await this.ready()
    const query: DocumentFilter<WaitEventDocument> = {
      status: 'waiting',
      ...(filter?.tenantId !== undefined ? { tenantId: filter.tenantId } : {}),
      ...(filter?.projectId !== undefined ? { projectId: filter.projectId } : {}),
      ...(filter?.runId !== undefined ? { runId: filter.runId } : {}),
      ...(filter?.eventType !== undefined ? { eventType: filter.eventType } : {}),
      ...(filter?.correlationKey !== undefined ? { correlationKey: filter.correlationKey } : {}),
    }
    const docs = await this.database.find<WaitEventDocument>(COLLECTION, query)
    return docs.map((doc) => this.toRecord(doc))
  }
}
