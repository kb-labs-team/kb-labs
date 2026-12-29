import type { AgentConfig, AgentEvent, TaskResult } from '../../contracts/index.js';
import { resolveRuntimeMode, type RuntimeEngine } from '../../runtime/index.js';

// A blocking profile may reject or replace even a well-formed answer. Keep
// operational events and token counters visible while withholding the draft.
export function beforeValidation(event: AgentEvent): AgentEvent | undefined {
  switch (event.type) {
    case 'llm:stream':
    case 'llm:chunk':
    case 'llm:debug':
      return undefined;
    case 'llm:end':
      return { ...event, data: { ...event.data, content: undefined } };
    case 'tool:start':
      return event.data.toolName === 'report' ? { ...event, data: { ...event.data, input: {} } } : event;
    case 'tool:end':
      return event.data.toolName === 'report'
        ? { ...event, data: { ...event.data, output: undefined, metadata: undefined } } : event;
    default:
      return event;
  }
}

function failure(initial: TaskResult, message: string, reason = 'error'): TaskResult {
  return { ...initial, success: false, summary: message, error: message,
    metrics: { ...initial.metrics, stopReasonCode: reason } };
}

async function mapResult(
  runtime: RuntimeEngine, initial: TaskResult, config: AgentConfig,
  task: string, sessionId: string, metadata: Record<string, unknown>,
): Promise<TaskResult> {
  const mode = config.mode?.mode ?? 'execute';
  let result = initial;
  for (const mapper of runtime.getActiveProfile()?.resultMappers ?? []) {
    const mapped = await mapper.map({
      state: runtime.getKernel(), answer: result.summary, mode: resolveRuntimeMode(mode),
      task, sessionId, workingDir: config.workingDir, metadata,
    });
    if (!mapped) { continue; }
    const update = mapped.taskResult;
    result = {
      ...result, ...update,
      summary: update?.summary ?? mapped.summary ?? result.summary,
      success: result.success && update?.success !== false,
      changeVerification: initial.changeVerification,
      metrics: { ...result.metrics, ...update?.metrics },
    };
    Object.assign(metadata, mapped.runtimeMetadata);
  }

  return result;
}

/** Resolve extensions before publishing an outcome. A mapper may narrow success only. */
export async function settleRun(
  runtime: RuntimeEngine | null,
  initial: TaskResult,
  config: AgentConfig,
  task: string,
  runId: string,
  signal: AbortSignal,
  metadata: Record<string, unknown> = {},
): Promise<TaskResult> {
  const { sessionId } = config;
  const mode = config.mode?.mode ?? 'execute';
  if (signal.aborted) { return failure(initial, 'Execution aborted', 'abort_signal'); }
  if (initial.success && initial.changeVerification && ['failed', 'pending'].includes(initial.changeVerification.status)) {
    return failure(initial, 'Required verification did not pass.', 'report_incomplete');
  }
  if (initial.success && !initial.summary.trim()) { return failure(initial, 'Missing final answer.'); }
  if (!runtime || !sessionId) { return initial; }
  let stage = 'result mapping';
  try {
    await runtime.waitForEvidence();
    const result = await mapResult(runtime, initial, config, task, sessionId, metadata);
    if (signal.aborted) { return failure(initial, 'Execution aborted', 'abort_signal'); }
    if (result.success && !result.summary.trim()) { return failure(initial, 'Missing final answer.'); }
    stage = 'output validation or persistence';
    const completion = await runtime.completeRun({
      sessionId, runId, mode, signal, summary: result.summary,
      filesRead: initial.filesRead, filesModified: initial.filesModified, filesCreated: initial.filesCreated,
      metadata: Object.keys(metadata).length ? metadata : undefined,
    });
    const blocked = completion.blockedByPolicy;
    if (signal.aborted) { return failure(initial, 'Execution aborted', 'abort_signal'); }
    const safeCompletion = blocked ? { ...completion,
      validationResults: [{verdict: 'block', rationale: 'Required output validation did not pass.'}],
    } : completion;
    return {
      ...result,
      success: result.success && !blocked,
      summary: blocked ? 'Required output validation did not pass.' : result.summary,
      metrics: { ...result.metrics, runtimeCompletion: safeCompletion,
        stopReasonCode: blocked || (initial.success && !result.success) ? 'error' : initial.metrics?.stopReasonCode },
    };
  } catch {
    // Extension exceptions may contain the draft, raw tool output or private paths.
    if (signal.aborted) { return failure(initial, 'Execution aborted', 'abort_signal'); }
    const message = 'Could not complete ' + stage + '. Check the active runtime profile and session storage.';
    return failure(initial, message);
  }
}
