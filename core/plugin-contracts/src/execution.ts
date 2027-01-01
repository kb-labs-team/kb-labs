import type { ExecutionError } from '@kb-labs/core-platform';

/**
 * Execution metadata and results for plugin execution.
 */

/**
 * Execution metadata from runner layer.
 */
export interface ExecutionMeta {
  /** Execution start time (Unix timestamp ms) */
  startTime: number;

  /** Execution end time (Unix timestamp ms) */
  endTime: number;

  /** Execution duration in milliseconds */
  duration: number;

  /** Plugin ID that was executed */
  pluginId: string;

  /** Plugin version */
  pluginVersion: string;

  /** Handler ID (command, route, etc.) */
  handlerId?: string;

  /** Request ID for distributed tracing */
  requestId: string;

  /** Tenant ID (for multi-tenancy) */
  tenantId?: string;
}

/**
 * Result from runner layer (subprocess, worker, etc.)
 */
export interface RunResult<T> {
  /** Success indicator */
  ok: boolean;

  /** Result data (if successful) */
  data?: T;

  /** Error (if failed) */
  error?: ExecutionError;

  /** Execution metadata */
  executionMeta: ExecutionMeta;

  /**
   * Resolves once any `ctx.api.lifecycle.waitUntil(...)` background promises
   * and deferred cleanups have settled. Present only when the handler
   * registered background work before returning.
   */
  backgroundCompletion?: Promise<void>;
}
