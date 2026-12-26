/**
 * @module @kb-labs/workflow-steps/wait-event
 * Types and handler for builtin:wait-event step
 *
 * Wait-event steps suspend workflow execution until a matching durable event
 * arrives or the configured timeout expires (ADR-0069).
 */

/**
 * Input for builtin:wait-event step (spec.with)
 */
export interface WaitEventInput {
  /** Event type to wait for (e.g. "ci.check_suite.completed") */
  event: string;

  /** Optional payload match filter (dot-path equality, primitive equality, array membership) */
  match?: Record<string, unknown>;

  /** Correlation key scoping the wait (e.g. PR head SHA) */
  correlationKey: string;

  /** Maximum time to wait in milliseconds before timing out */
  timeoutMs: number;

  /** Optional lookback window in milliseconds for pre-arrival events */
  lookbackMs?: number;

  /** Behavior when the wait times out (default: "fail") */
  onTimeout?: 'fail' | 'continue';
}

/**
 * Output produced by a settled builtin:wait-event step
 */
export interface WaitEventOutput {
  matched: boolean;
  timedOut: boolean;
  eventId?: string;
  eventType?: string;
  payload?: Record<string, unknown>;
  matchedAt?: string;
}

/**
 * Suspension result returned by WaitEventHandler.handle()
 */
export interface WaitEventResult {
  status: 'waiting';
  reason: 'wait-event';
  input: WaitEventInput;
}

/**
 * WaitEventHandler — signals the workflow engine to suspend and wait for a
 * matching durable event or timeout.
 */
export class WaitEventHandler {
  static readonly uses = 'builtin:wait-event';

  handle(input: WaitEventInput): WaitEventResult {
    return { status: 'waiting', reason: 'wait-event', input };
  }
}
