/**
 * LinearExecutionLoop — SDK-native implementation of ExecutionLoop.
 *
 * Implements the agent-sdk ExecutionLoop interface:
 *   run(ctx: LoopContext): Promise<LoopResult>
 *
 * LoopContext (from agent-sdk) provides only infrastructure primitives:
 *   - run: RunContext          — shared run state
 *   - appendMessage()         — only way to mutate message history
 *   - callLLM()               — LLM call with middleware pipeline applied
 *   - executeTools()          — tool execution with guards + processors applied
 *
 * All business logic (stop detection, report extraction, loop detection)
 * lives here — not in LoopContext. This keeps the contract minimal.
 *
 * Check cancellation, budget and middleware before requesting another turn.
 * Reject interrupted generations and mixed action/report batches before dispatch.
 * Text and explicit reports pass through the same completion checks.
 * Repetition and iteration limits end unfinished runs with a typed reason.
 *
 * Returns LoopOutput — AgentRunner builds the full TaskResult from it.
 */

import { VerificationState } from './verification-state.js';
import type { ResolvedTool } from '../../contracts/tool-pack.js';
import type { IterationSnapshot, RunEvaluation } from '../../contracts/index.js';
import type {
  ControlAction, ExecutionLoop, LoopContext, LoopResult, LoopOutput, LLMCallResult,
  RunContext, ToolCallInput, ToolOutput,
} from '../../sdk/index.js';
import { extractQuotaExceededPayload } from './quota-helpers.js';

import { canonicalJson } from '../tools/canonical-json.js';

// ─── Internal stop priorities ─────────────────────────────────────────────────

const PRIORITY = {
  ABORT: 0,
  REPORT: 1,
  HARD_BUDGET: 2,
  MAX_ITER: 3,
  LOOP: 4,
  NO_TOOLS: 5,
} as const;

interface StopResult {
  priority: number;
  reasonCode: string;
  reason: string;
  answer?: string;
  metadata?: Record<string, unknown>;
}

// ─── Loop detection helper ────────────────────────────────────────────────────

class LoopDetector {
  private readonly history: string[] = [];
  private readonly windowSize: number;

  constructor(windowSize = 6) {
    this.windowSize = windowSize;
  }

  /** Record tool calls and return true if a repeat pattern is detected. */
  check(calls: ToolCallInput[], readPositions: ReadonlyMap<string, number>): boolean {
    // Only trust a read position confirmed by the tool, never a requested offset.
    const sig = calls.map(c => {
      const normalized = { ...c.input as Record<string, unknown> };
      delete normalized['offset'];
      if (c.name === 'fs_read' && readPositions.has(c.id)) {normalized['offset'] = readPositions.get(c.id);}
      delete normalized['limit'];
      return `${c.name}:${canonicalJson(normalized)}`;
    }).join('|');
    this.history.push(sig);
    if (this.history.length > this.windowSize) {
      this.history.shift();
    }

    if (this.history.length < this.windowSize) {return false;}

    const half = this.windowSize / 2;
    const last = this.history.slice(-half).join('>>>');
    const prev = this.history.slice(-this.windowSize, -half).join('>>>');
    return last === prev;
  }
}

// ─── LinearExecutionLoop ──────────────────────────────────────────────────────

interface ExecutionPolicy {
  name?: string;
  requiredInitially?: boolean;
  pendingFailure?(): string | undefined;
  operationIdentity?(name: string, input: ToolCallInput['input']): readonly unknown[];
  resolve(name: string): Pick<ResolvedTool, 'readOnly' | 'verification'> | undefined;
}

export class LinearExecutionLoop implements ExecutionLoop {
  constructor(private readonly policy?: ExecutionPolicy) {}

  async run(ctx: LoopContext): Promise<LoopResult> {
    const { run } = ctx;
    const loopDetector = new LoopDetector();
    const progress = new InspectionProgress();
    run.meta.set('loop', 'explicitReportRequired', false);
    const reports = new RunReports(this.policy);
    let retryingCutoff = false;
    let totalTokens = 0;

    for (let i = 0; i < run.maxIterations; i++) {
      run.iteration = i + 1;
      if (isAborted(run)) { return aborted(); }
      const stop = beforeModelCall(run, await ctx.beforeIteration());
      if (stop) { return stop; }

      let response: LLMCallResult;
      try {
        response = await ctx.callLLM();
      } catch (err) {
        if (isAborted(run)) { return aborted(); }
        const quotaPayload = extractQuotaExceededPayload(err);
        if (quotaPayload) {
          return quotaExceededStop(run, quotaPayload);
        }
        const msg = err instanceof Error ? err.message : String(err);
        return failure(`LLM call failed: ${msg}`);
      }

      // Track tokens (BudgetMiddleware reads RunContext.meta independently)
      if (response.usage) {
        totalTokens += response.usage.promptTokens + response.usage.completionTokens;
        run.meta.set('loop', 'totalTokens', totalTokens);
      }

      if (isAborted(run)) { return aborted(); }

      const toolCalls = response.toolCalls ?? [];
      const issue = responseIssue(response, toolCalls);
      if (issue) {
        const result = await rejectResponse(ctx, toolCalls, issue, retryingCutoff);
        if (result) { return result; }
        retryingCutoff = issue === 'truncated';
        continue;
      }
      retryingCutoff = false;

      progress.publish(run, response, toolCalls);
      const explicit = toolCalls[0]?.name === 'report' ? toolCalls[0] : undefined;
      const result = explicit || !toolCalls.length
        ? await reports.finish(ctx, progress, response, explicit)
        : await executeBatch(ctx, toolCalls, reports, progress, loopDetector, totalTokens);
      if (result) { return result; }
    }

    if (run.maxIterations <= 0) { return failure('No iterations executed (maxIterations = 0)'); }
    return complete({
      priority: PRIORITY.MAX_ITER, reasonCode: 'max_iterations',
      reason: `Maximum iterations reached (${run.maxIterations}). Returning partial result with collected evidence.`,
    });
  }
}

function isAborted(run: RunContext): boolean {
  return run.abortSignal.aborted || run.aborted;
}

function aborted(): LoopResult {
  return complete({ priority: PRIORITY.ABORT, reasonCode: 'abort_signal', reason: 'Execution aborted' });
}

function quotaExceededStop(
  run: RunContext,
  quotaPayload: NonNullable<ReturnType<typeof extractQuotaExceededPayload>>,
): LoopResult {
  run.meta.set('quota', 'exceeded', quotaPayload);
  run.meta.set('quota', 'errorEnvelope', quotaPayload.envelope);
  return complete({
    priority: PRIORITY.HARD_BUDGET,
    reasonCode: 'quota_exceeded',
    reason: quotaPayload.envelope.message,
    answer: quotaPayload.envelope.message,
    metadata: {
      errorEnvelope: quotaPayload.envelope,
      resumable: true,
      quota: quotaPayload,
    },
  });
}

function beforeModelCall(run: RunContext, action: ControlAction): LoopResult | undefined {
  if (isAborted(run)) { return aborted(); }
  // Preserve the typed budget outcome when BudgetMiddleware both records
  // exhaustion and requests an immediate stop.
  if (run.meta.get<boolean>('budget', 'exhausted')) {
    return complete({
      priority: PRIORITY.HARD_BUDGET,
      reasonCode: 'hard_budget',
      reason: run.meta.get<string>('budget', 'exhaustedReason') ?? 'Token budget exhausted',
    });
  }

  if (action === 'stop') {
    return complete({
      priority: PRIORITY.HARD_BUDGET,
      reasonCode: 'middleware_stop',
      reason: 'Middleware requested stop',
    });
  }
  if (action === 'escalate') {
    return { outcome: 'escalate', reason: 'Middleware requested tier escalation' };
  }
  return undefined;
}

type ResponseIssue = 'interrupted' | 'truncated' | 'mixed';

function responseIssue(response: LLMCallResult, calls: ToolCallInput[]): ResponseIssue | undefined {
  if (['error', 'aborted', 'cancelled', 'canceled', 'incomplete', 'content_filter'].includes(response.stopReason ?? '')) {
    return 'interrupted';
  }
  if (response.stopReason === 'max_tokens' || response.stopReason === 'length') { return 'truncated'; }
  if (calls.length > 1 && calls.some(call => call.name === 'report')) { return 'mixed'; }
  return undefined;
}

async function rejectResponse(
  ctx: LoopContext, toolCalls: ToolCallInput[], issue: ResponseIssue, retryingCutoff: boolean,
): Promise<LoopResult | undefined> {
  const { run } = ctx;
  const interrupted = issue === 'interrupted';
  const truncated = issue === 'truncated';
  const reason = issue === 'mixed'
    ? 'No calls ran. Send actions first, then report alone after reviewing their results.'
    : interrupted
      ? 'Model generation interrupted. No calls were executed.'
      : 'Model output limit reached. Calls from this response were not executed.';
  const feedback = truncated ? reason + ' Retry with a shorter complete response or smaller calls.' : reason;
  for (const call of toolCalls) {
    ctx.appendMessage({ role: 'tool', toolCallId: call.id, content: feedback, metadata: { isError: true } });
  }
  if (!toolCalls.length && !interrupted && !retryingCutoff && run.iteration < run.maxIterations) {
    ctx.appendMessage({ role: 'user', content: '[Run status] ' + feedback });
  }
  await ctx.afterIteration();
  if (interrupted || (truncated && (retryingCutoff || run.iteration >= run.maxIterations))) {
    return complete({ priority: PRIORITY.REPORT, reasonCode: 'report_incomplete', reason });
  }
  return undefined;
}

interface ToolBatch {
  inputs: ToolCallInput[];
  outputs: ToolOutput[];
  successfulIds: ReadonlySet<string>;
}

// A successful retry clears the same request. A different route needs
// host-proven equivalence and explicit attribution in the final report.
class DeniedOperations {
  private readonly pending = new Map<string, string>();
  private readonly alternatives = new Map<string, string>();

  observe({ inputs, outputs, successfulIds }: ToolBatch, policy?: ExecutionPolicy): void {
    const identity = (call: ToolCallInput) =>
      canonicalJson(policy?.operationIdentity?.(call.name, call.input) ?? [call.name, call.input]);
    const denied = new Set(outputs.filter(out => out.metadata?.missingMcpTool ||
      (!out.success && (out.metadata?.policyDenied || out.metadata?.mcpFailed))).map(out => out.toolCallId));
    if (denied.size) {
      this.alternatives.clear();
      for (const input of inputs) {
        if (denied.has(input.id)) { this.pending.set(identity(input), input.name); }
      }
      return;
    }
    if (!this.pending.size) { return; }
    for (const input of inputs) {
      if (!successfulIds.has(input.id) || policy?.resolve(input.name)?.verification ||
          ['tool_search', 'update_plan', 'ask_user', 'ask_parent'].includes(input.name) ||
          outputs.find(out => out.toolCallId === input.id)?.metadata?.discoveryOnly) { continue; }
      const key = identity(input);
      const original = this.pending.get(key);
      if (!original) { continue; }
      if (original === input.name) { this.pending.delete(key); }
      else { this.alternatives.set(key, input.name); }
    }
  }

  blocks(input: ToolCallInput['input'] | undefined, blocker: boolean): boolean {
    if (!this.pending.size) { return false; }
    if (blocker || input?.status !== 'complete' || typeof input.alternativeTool !== 'string') { return true; }
    return [...this.pending.keys()].some(key => this.alternatives.get(key) !== input.alternativeTool);
  }
}

/** All report state is local to one run, including retries and outstanding checks. */
class RunReports {
  private readonly denied = new DeniedOperations();
  private readonly verification: VerificationState;
  private reminded = false;
  private pendingReminder = false;
  private retriedIncomplete = false;
  private lastRejection: string | undefined;

  constructor(private readonly policy?: ExecutionPolicy) {
    this.verification = new VerificationState(policy?.name, policy?.requiredInitially);
  }

  observe(run: RunContext, batch: ToolBatch): void {
    this.denied.observe(batch, this.policy);
    if (!this.policy?.name) { return; }
    const { inputs, outputs } = batch;
    for (const input of inputs) {
      const tool = this.policy.resolve(input.name);
      const result = outputs.find(out => out.toolCallId === input.id);
      this.verification.observe({
        toolName: input.name, verification: tool?.verification, result,
        mutates: Boolean(tool && !tool.readOnly && !tool.verification &&
          !result?.metadata?.policyDenied && !result?.metadata?.missingMcpTool),
        singleCall: inputs.length === 1,
      });
    }
    if (this.verification.status) { run.meta.set('verification', 'status', this.verification.status); }
  }

  onNewEvidence(): void {
    this.lastRejection = undefined;
  }

  /** Undefined requests another iteration. Each branch owns its lifecycle hook. */
  async finish(
    ctx: LoopContext, progress: InspectionProgress, response: LLMCallResult, explicit?: ToolCallInput,
  ): Promise<LoopResult | undefined> {
    const { run } = ctx;
    const input = explicit?.input;
    const answer = explicit ? input?.answer : response.content;
    if (typeof answer !== 'string' || !answer.trim()) {
      await ctx.afterIteration();
      return complete({ priority: PRIORITY.REPORT, reasonCode: 'report_incomplete', reason: 'Missing final answer.' });
    }
    const explanation = typeof input?.blocker === 'string' ? input.blocker.trim() : '';
    const blocker = explanation.length > 0;
    const blocked = this.denied.blocks(input, blocker);
    const incomplete = blocked || blocker || input?.status === 'incomplete' ||
      (this.retriedIncomplete && input?.status !== 'complete');
    if (!incomplete && this.verification.needsVerification) {
      return this.requestVerification(ctx, explicit);
    }

    const pending = !incomplete && input?.outcome !== 'failed' && input?.outcome !== 'blocked'
      ? this.policy?.pendingFailure?.() : undefined;
    if (pending) {
      if (this.pendingReminder || run.iteration >= run.maxIterations) {
        await ctx.afterIteration();
        return complete({priority: PRIORITY.REPORT, reasonCode: 'report_incomplete', reason: pending});
      }
      this.pendingReminder = true;
      const feedback = pending + ' Retry only if safe and permitted, using the same operation and directory. Otherwise report incomplete.';
      ctx.appendMessage(explicit
        ? {role: 'tool', toolCallId: explicit.id, content: feedback, metadata: {isError: true}}
        : {role: 'user', content: '[Run requirement] ' + feedback});
      await ctx.afterIteration();
      return undefined;
    }

    let metadata: Record<string, unknown> | undefined;
    if (explicit || run.tools.some(tool => tool.name === 'report')) {
      const validation = await this.validate(ctx, explicit, answer);
      if (!validation.accepted) { return validation.stop; }
      metadata = validation.metadata;
    }

    // A terminal report cannot consume a new working-memory summary.
    // Still run lifecycle hooks for persisted facts, traces and accounting.
    if (!incomplete) { run.meta.set('loop', 'finalAnswerValidated', true); }
    await ctx.afterIteration();
    if (isAborted(run)) { return aborted(); }
    if (this.canRetry(run, progress, input, blocked || blocker)) {
      this.retryIncomplete(ctx, progress);
      return undefined;
    }
    return complete({
      priority: explicit ? PRIORITY.REPORT : PRIORITY.NO_TOOLS,
      reasonCode: incomplete ? 'report_incomplete' : explicit ? 'report_complete' : 'no_tool_calls',
      reason: incomplete ? 'Required work is incomplete' : 'Final answer validated',
      // Include the reason before result mapping and output validation. Never
      // attach unvalidated report fields in a transport or after settlement.
      answer: blocker && !answer.includes(explanation) ? answer + '\n\n' + explanation : answer,
      metadata,
    });
  }

  private async requestVerification(ctx: LoopContext, explicit?: ToolCallInput): Promise<LoopResult | undefined> {
    const { run } = ctx;
    const reason = 'Required verification has no passing result after the last edit.';
    if (this.reminded || run.iteration >= run.maxIterations) {
      await ctx.afterIteration();
      return complete({ priority: PRIORITY.REPORT, reasonCode: 'report_incomplete', reason });
    }
    this.reminded = true;
    const feedback = reason + ' Call ' + this.policy?.name + ' in its own turn. Repair failures or report incomplete with the blocker.';
    ctx.appendMessage(explicit
      ? {role: 'tool', toolCallId: explicit.id, content: feedback, metadata: {isError: true}}
      : {role: 'user', content: '[Run requirement] ' + feedback});
    await ctx.afterIteration();
    return undefined;
  }

  private async validate(ctx: LoopContext, explicit: ToolCallInput | undefined, answer: string): Promise<
    { accepted: true; metadata: ToolOutput['metadata'] } | { accepted: false; stop?: LoopResult }
  > {
    const { run } = ctx;
    const call = explicit ?? {
      id: 'report-final-' + run.requestId + '-' + run.iteration,
      name: 'report', input: {answer, confidence: 0.5},
    };
    if (!explicit) {
      ctx.appendMessage({ role: 'assistant', content: '', toolCalls: [call] });
    }
    try {
      const results = await ctx.executeTools([call]);
      const report = results.find(item => item.toolCallId === call.id);
      if (!report) {
        await ctx.afterIteration();
        return { accepted: false, stop: failure('Report validation failed: missing tool result') };
      }
      if (report.success) { return { accepted: true, metadata: report.metadata }; }

      await ctx.afterIteration();
      const rejection = canonicalJson([report.metadata?.code, report.output]);
      if (this.lastRejection === rejection && run.iteration < run.maxIterations) {
        const stop = complete({
          priority: PRIORITY.REPORT, reasonCode: 'report_incomplete',
          reason: 'Report rejected twice without new supporting evidence. Resolve the outstanding validation requirement before retrying.',
        });
        return { accepted: false, stop };
      }
      this.lastRejection = rejection;
      return { accepted: false };
    } catch (err) {
      const quotaPayload = extractQuotaExceededPayload(err);
      if (quotaPayload) {
        await ctx.afterIteration();
        return { accepted: false, stop: quotaExceededStop(run, quotaPayload) };
      }
      await ctx.afterIteration();
      return { accepted: false, stop: failure('Report validation failed: could not validate the final report') };
    }
  }

  private canRetry(
    run: RunContext, progress: InspectionProgress, input: ToolCallInput['input'] | undefined, blocked: boolean,
  ): boolean {
    const max = run.meta.get<number>('budget', 'maxTokens') ?? 0;
    const used = run.meta.get<number>('budget', 'tokensUsed') ?? max;
    const retryBefore = this.verification.needsVerification ? run.meta.get<number>('budget', 'softLimit') ?? max / 2 : max / 2;
    return input?.status === 'incomplete' && !blocked && !this.retriedIncomplete &&
      max > 0 && used < retryBefore && run.maxIterations - run.iteration >= 3 &&
      progress.hasInspected && run.tools.some(tool => tool.name === 'fs_replace' || tool.name === 'fs_write');
  }

  private retryIncomplete(ctx: LoopContext, progress: InspectionProgress): void {
    const { run } = ctx;
    this.retriedIncomplete = true;
    run.meta.set('loop', 'explicitReportRequired', true);
    const available = run.tools.map(tool => tool.name)
      .filter(name => ['fs_replace', 'fs_write', 'fs_patch', this.policy?.name].includes(name));
    ctx.appendMessage({ role: 'user', content: [
      '[Run status] Incomplete report with budget left. Continue the next authorized action if feasible.',
      progress.onlyListed
        ? 'Only directory entries inspected. Read the relevant source before deciding what to edit.' : '',
      'Exposed tools: ' + available.join(', ') + '. Respect read-only scope and approval requirements.',
      this.verification.needsVerification ? 'After edits call ' + this.policy?.name + ' alone and address failures.' : '',
      'Report a concrete blocker if incomplete. Use status="complete" only after checking the finished work.',
    ].filter(Boolean).join(' ') });
  }
}

class InspectionProgress {
  private publicUpdates = 0;
  private successfulReads = 0;
  private successfulSearches = 0;
  private listedWorkspace = false;
  private reportedReads = 0;
  private reportedSearches = 0;

  get hasInspected(): boolean {
    return this.listedWorkspace || this.successfulReads + this.successfulSearches > 0;
  }

  get onlyListed(): boolean {
    return this.listedWorkspace && !this.successfulReads && !this.successfulSearches;
  }

  observe({ inputs, successfulIds }: ToolBatch): void {
    for (const input of inputs) {
      if (!successfulIds.has(input.id)) { continue; }
      if (input.name === 'fs_list') { this.listedWorkspace = true; }
      if (input.name === 'fs_read') { this.successfulReads++; }
      if (input.name === 'grep_search') { this.successfulSearches++; }
    }
  }

  // Report only meaningful, successful work since the previous update.
  publish(run: RunContext, response: LLMCallResult, toolCalls: ToolCallInput[]): void {
    if (response.content?.trimStart().startsWith('<progress>')) {
      this.publicUpdates++;
      return;
    }
    if (response.content?.trim() || !toolCalls.length || toolCalls.some(call => call.name === 'report') ||
        this.publicUpdates >= 2 || (run.iteration !== 4 && run.iteration !== 8)) { return; }
    const reads = this.successfulReads - this.reportedReads;
    const searches = this.successfulSearches - this.reportedSearches;
    if (reads + searches < 3) { return; }
    const russian = /[а-яё]/i.test(run.task);
    const details = [
      ...(reads ? [russian ? `Чтений файлов: ${reads}` : `File reads: ${reads}`] : []),
      ...(searches ? [russian ? `Поисков: ${searches}` : `Searches: ${searches}`] : []),
    ];
    run.eventBus.emit('public:progress', { message: details.join('. ') + '.' });
    this.reportedReads = this.successfulReads;
    this.reportedSearches = this.successfulSearches;
    this.publicUpdates++;
  }
}

async function executeBatch(
  ctx: LoopContext, calls: ToolCallInput[], reports: RunReports, progress: InspectionProgress,
  loopDetector: LoopDetector, totalTokens: number,
): Promise<LoopResult | undefined> {
  const { run } = ctx;
  const inputs = calls.map(({ id, name, input }) => ({ id, name, input }));
  const readPositions = new Map<string, number>();
  try {
    const outputs = await ctx.executeTools(inputs);
    if (isAborted(run)) {
      await ctx.afterIteration();
      return aborted();
    }
    for (const output of outputs) {
      const position = output.metadata?.readFrom;
      if (output.success && typeof position === 'number' && Number.isSafeInteger(position) && position > 0) {
        readPositions.set(output.toolCallId, position);
      }
    }
    const successfulIds = new Set(outputs.filter(output => output.success).map(output => output.toolCallId));
    const batch = { inputs, outputs, successfulIds };
    reports.observe(run, batch);
    progress.observe(batch);
  } catch (err) {
    const quotaPayload = extractQuotaExceededPayload(err);
    if (quotaPayload) {
      await ctx.afterIteration();
      return quotaExceededStop(run, quotaPayload);
    }
    const msg = err instanceof Error ? err.message : String(err);
    await ctx.afterIteration();
    if (isAborted(run)) { return aborted(); }
    return failure(`Tool execution failed: ${msg}`);
  }
  if (isAborted(run)) {
    await ctx.afterIteration();
    return aborted();
  }

  const { snapshot, newRead } = recordProgress(run, inputs, totalTokens);
  if (snapshot.newEvidence) { reports.onNewEvidence(); }
  const { repeatsWithoutEvidence } = snapshot;
  const evaluation = await ctx.evaluateRun(snapshot);
  if (evaluation) {
    run.meta.set('evaluation', 'lastRecommendation', evaluation.recommendation);
    run.meta.set('evaluation', 'lastReadinessScore', evaluation.readinessScore);
    run.meta.set('evaluation', 'lastEvidenceGain', evaluation.evidenceGain);
    run.meta.set('evaluation', 'lastRationale', evaluation.rationale);
  }

  await ctx.afterIteration();
  if (applyRecommendation(ctx, evaluation?.recommendation)) { return undefined; }

  if (repeatsWithoutEvidence >= 2) {
    return complete({
      priority: PRIORITY.LOOP,
      reasonCode: 'repeated_without_progress',
      reason: 'Repeated tool intent without new evidence',
      answer: 'Agent is repeating similar actions without collecting new evidence. Returning partial result to avoid wasted iterations.',
    });
  }

  // ── Loop detection → complete with partial result (no forced escalation) ─
  if (loopDetector.check(inputs, readPositions) && !newRead) {
    return complete({
      priority: PRIORITY.LOOP,
      reasonCode: 'loop_detected',
      reason: 'Agent detected repeated tool-call pattern',
      answer: 'Agent detected a repeated tool-call loop. Returning partial result; refine scope or constraints to continue.',
    });
  }
  return undefined;
}

function recordProgress(
  run: RunContext, inputs: ToolCallInput[], totalTokens: number,
): { snapshot: IterationSnapshot; newRead: boolean } {
  const reads = run.meta.get<string[]>('files', 'read') ?? [];
  const modified = run.meta.get<string[]>('files', 'modified') ?? [];
  const created = run.meta.get<string[]>('files', 'created') ?? [];
  const evidenceCount = reads.length + modified.length + created.length;
  const prevEvidenceCount = run.meta.get<number>('loop', 'lastEvidenceCount') ?? 0;

  // Use the progress tracker's measured coverage, never the requested limit.
  const newRead = run.meta.get<number>('progress', 'newReadIteration') === run.iteration;
  const newEvidence = evidenceCount > prevEvidenceCount || newRead;

  // Keep offset in signature: chunk-reads of a large file (same path, different offsets)
  // must be treated as distinct calls, not repeats. Only strip limit (size hint, not identity).
  const toolSignature = inputs.map((t) => {
    const normalized = { ...t.input as Record<string, unknown> };
    delete normalized['limit'];
    return `${t.name}:${canonicalJson(normalized)}`;
  }).join('|');
  const lastToolSignature = run.meta.get<string>('loop', 'lastToolSignature') ?? '';
  let repeatsWithoutEvidence = run.meta.get<number>('loop', 'repeatsWithoutEvidence') ?? 0;
  let repeatNoEvidenceCount = run.meta.get<number>('loop', 'repeatNoEvidenceCount') ?? 0;
  if (!newEvidence && toolSignature === lastToolSignature) {
    repeatsWithoutEvidence += 1;
    repeatNoEvidenceCount += 1;
  } else {
    repeatsWithoutEvidence = 0;
  }

  run.meta.set('loop', 'lastEvidenceCount', evidenceCount);
  run.meta.set('loop', 'lastToolSignature', toolSignature);
  run.meta.set('loop', 'repeatsWithoutEvidence', repeatsWithoutEvidence);
  run.meta.set('loop', 'repeatNoEvidenceCount', repeatNoEvidenceCount);
  run.meta.set(
    'loop',
    'lastIterationSummary',
    `Iteration ${run.iteration}: tools=${inputs.map((t) => t.name).join(', ')}; ` +
      `evidence=${newEvidence ? 'new' : 'none'}; files(read=${reads.length}, modified=${modified.length}, created=${created.length})`,
  );

  const snapshot: IterationSnapshot = {
    iteration: run.iteration,
    maxIterations: run.maxIterations,
    toolNames: inputs.map((t) => t.name),
    toolSignature,
    totalTokens,
    evidenceCount,
    evidenceDelta: Math.max(0, evidenceCount - prevEvidenceCount),
    filesReadCount: reads.length,
    filesModifiedCount: modified.length,
    filesCreatedCount: created.length,
    newEvidence,
    repeatsWithoutEvidence,
    repeatNoEvidenceCount,
    lastIterationSummary: run.meta.get<string>('loop', 'lastIterationSummary'),
  };
  return { snapshot, newRead };
}

/** A first synthesis request defers loop detection for this iteration. */
function applyRecommendation(ctx: LoopContext, recommendation: RunEvaluation['recommendation'] | undefined): boolean {
  const { run } = ctx;
  if (recommendation === 'narrow') {
    const narrowNudgeSent = run.meta.get<boolean>('evaluation', 'narrowNudgeSent') ?? false;
    if (!narrowNudgeSent) {
      run.meta.set('evaluation', 'narrowNudgeSent', true);
      ctx.appendMessage({
        role: 'system',
        content:
          'Recent steps are not adding enough new evidence. Narrow the search to the most important unresolved gaps before continuing.',
      });
    }
  }

  if (recommendation === 'synthesize') {
    const synthesisNudgeSent = run.meta.get<boolean>('evaluation', 'synthesisNudgeSent') ?? false;
    if (!synthesisNudgeSent) {
      run.meta.set('evaluation', 'synthesisNudgeSent', true);
      ctx.appendMessage({
        role: 'system',
        content:
          'You now have enough evidence to produce the best bounded answer available. Prefer synthesizing from verified evidence instead of starting new exploration.',
      });
      return true;
    }
  }
  return false;
}

function complete(stop: StopResult): LoopResult {
  const successfulStops = new Set(['report_complete', 'no_tool_calls']);
  const outcome = stop.metadata?.['outcome'];
  const unsuccessful = outcome === 'blocked' || outcome === 'failed';
  const result: LoopOutput = {
    answer: stop.answer ?? stop.reason,
    reasonCode: unsuccessful ? 'report_' + outcome : stop.reasonCode,
    success: !unsuccessful && successfulStops.has(stop.reasonCode),
    metadata: { stopPriority: stop.priority, ...(stop.metadata ?? {}) },
  };
  return { outcome: 'complete', result };
}

function failure(reason: string): LoopResult {
  const result: LoopOutput = {
    answer: reason,
    reasonCode: 'error',
    success: false,
    metadata: { stopPriority: -1 },
  };
  return { outcome: 'complete', result };
}
