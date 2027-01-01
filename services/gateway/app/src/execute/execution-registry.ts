/**
 * @module gateway-app/execute/execution-registry
 *
 * Tracks active executions with AbortController for cancellation and
 * project/plugin/principal authorization ownership (ADR-0063 §5.3, `S-402.6`, `S-402.8`).
 */

import type { CancellationReason } from '@kb-labs/core-contracts';
import type { BillingContext } from '@kb-labs/core-platform';

export interface ActiveExecution {
  executionId: string;
  requestId: string;
  namespaceId: string;
  projectId?: string;
  hostId: string;
  pluginId: string;
  handlerRef: string;
  initiatorUserId?: string;
  initiatorTokenId?: string;
  /** Authoritative server-side billing context propagated to `/api/v1/internal/adapter-call` (P1-D). */
  billing?: BillingContext;
  /** True when execution is dispatched through a lease queue so any leased host may serve it. */
  allowLeasedHost?: boolean;
  controller: AbortController;
  startedAt: number;
  cancelledReason?: CancellationReason;
}

export class ExecutionRegistry {
  private executions = new Map<string, ActiveExecution>();

  /** Register a new execution. Returns AbortSignal to wire into the dispatch. */
  register(entry: Omit<ActiveExecution, 'controller' | 'startedAt'>): AbortSignal {
    const controller = new AbortController();
    this.executions.set(entry.executionId, {
      ...entry,
      controller,
      startedAt: Date.now(),
    });
    return controller.signal;
  }

  /** Cancel an execution by ID. Returns true if found and aborted. */
  cancel(executionId: string, reason: CancellationReason): boolean {
    const entry = this.executions.get(executionId);
    if (!entry) { return false; }
    if (entry.controller.signal.aborted) { return false; }

    entry.cancelledReason = reason;
    entry.controller.abort(reason);
    return true;
  }

  /** Remove a completed/cancelled execution. */
  remove(executionId: string): void {
    this.executions.delete(executionId);
  }

  /** Get an active execution. */
  get(executionId: string): ActiveExecution | undefined {
    return this.executions.get(executionId);
  }

  /** List all active executions. */
  list(): ActiveExecution[] {
    return [...this.executions.values()];
  }

  /** Cancel all executions dispatched to a host (on host disconnect or deregister). */
  cancelByHost(hostId: string, reason: CancellationReason, namespaceId?: string): string[] {
    const cancelled: string[] = [];
    for (const entry of this.executions.values()) {
      if (
        entry.hostId === hostId &&
        (namespaceId === undefined || entry.namespaceId === namespaceId) &&
        !entry.controller.signal.aborted
      ) {
        entry.cancelledReason = reason;
        entry.controller.abort(reason);
        cancelled.push(entry.executionId);
      }
    }
    return cancelled;
  }

  /** Number of active executions. */
  get size(): number {
    return this.executions.size;
  }
}

/** Singleton — shared across Gateway process. */
export const executionRegistry = new ExecutionRegistry();
