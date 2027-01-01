import type { AgentEvent, StatsResponse } from '../contracts/index.js';
import { vendorUsage } from '../backends/usage.js';

/** Operational traces deliberately omit transcript, inputs, outputs and arbitrary metadata. */
export function runMetric(event: AgentEvent) {
  const base = {
    type: event.type, timestamp: event.timestamp, runId: event.runId, sessionSeq: event.sessionSeq,
    agentId: event.agentId, parentAgentId: event.parentAgentId, toolCallId: event.toolCallId,
  };
  switch (event.type) {
    case 'agent:start': return { ...base, data: { tier: event.data.tier, toolCount: event.data.toolCount } };
    case 'agent:end': {
      const { success, iterations, tokensUsed, durationMs, changeVerification } = event.data;
      return { ...base, data: { success, iterations, tokensUsed, durationMs, verification: changeVerification?.status },
        ...(event.metadata?.backendId === 'codex'
          ? { metadata: { backendId: 'codex', usage: vendorUsage(event.metadata.usage) } } : {}) };
    }
    case 'agent:error': return { ...base, data: { recoverable: event.data.recoverable } };
    case 'iteration:start':
    case 'iteration:end': return { ...base, iteration: event.data.iteration, data: { iteration: event.data.iteration } };
    case 'llm:start': {
      const { tier, messageCount, toolCount, systemPromptChars } = event.data;
      return { ...base, data: { tier, messageCount, toolCount, systemPromptChars } };
    }
    case 'llm:end': {
      const { model, tokensUsed, promptTokens, completionTokens, cachedTokens, durationMs, costUsd, toolCallCount } = event.data;
      return { ...base, data: { model, tokensUsed, promptTokens, completionTokens, cachedTokens, durationMs, costUsd, toolCallCount } };
    }
    case 'tool:confirmation': {
      const { interaction, pending } = event.data;
      return { ...base, data: { id: interaction.id, toolName: interaction.toolName, pending } };
    }
    case 'tool:start':
    case 'tool:error': return { ...base, data: { toolName: event.data.toolName } };
    case 'tool:end': {
      const { toolName, success, durationMs, outputLength } = event.data;
      return { ...base, data: { toolName, success, durationMs, outputLength } };
    }
    default: return undefined;
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

/** Handle both legacy task events and the run lifecycle. Progress alone never closes a run. */
export function traceOutcome(entries: readonly unknown[]): StatsResponse['status'] {
  for (let i = entries.length - 1; i >= 0; i--) {
    const row = record(entries[i]);
    if (row.parentAgentId) { continue; }
    const data = record(row.data);
    switch (row.type) {
      case 'agent:end':
      case 'task:end':
      case 'task_end': {
        if (row.stopped || data.stopped) { return 'incomplete'; }
        const success = data.success ?? row.success;
        return success === true ? 'success' : success === false ? 'failed' : 'incomplete';
      }
      case 'agent:start': return 'incomplete';
      case 'agent:error':
      case 'error:captured':
        if (!(data.recoverable ?? row.recoverable)) { return 'failed'; }
    }
  }
  return 'incomplete';
}

export function traceUsage(entries: readonly unknown[]) {
  const samples: Array<ReturnType<typeof vendorUsage> & { cost: unknown; total: unknown }> = [];
  let starts = 0;
  let aggregate = false;
  for (const entry of entries) {
    const row = record(entry);
    const data = record(row.data);
    const metadata = record(row.metadata);
    if (row.type === 'llm:start' || row.type === 'llm_call') { starts++; }
    if (row.type === 'agent:end' && metadata.backendId === 'codex') {
      aggregate = true;
      samples.push({ ...vendorUsage(metadata.usage), cost: undefined, total: undefined });
    } else if (row.type === 'llm:end' || row.type === 'llm:call') {
      const legacy = record(record(row.response).usage);
      const usage = vendorUsage({
        inputTokens: data.promptTokens ?? legacy.inputTokens, outputTokens: data.completionTokens ?? legacy.outputTokens,
        cachedInputTokens: data.cachedTokens ?? legacy.cachedInputTokens,
      });
      samples.push({ ...usage, cost: data.costUsd ?? record(row.cost).totalCost, total: data.tokensUsed ?? legacy.totalTokens });
    }
  }
  const sum = (pick: (sample: typeof samples[number]) => unknown) => {
    if (!samples.length) { return null; }
    let total = 0;
    for (const sample of samples) {
      const value = pick(sample);
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) { return null; }
      total += value;
    }
    return total;
  };
  return {
    llm: {
      calls: aggregate ? null : Math.max(starts, samples.length),
      inputTokens: sum(s => s.inputTokens), outputTokens: sum(s => s.outputTokens),
      cachedTokens: sum(s => s.cachedInputTokens),
      totalTokens: sum(s => s.inputTokens !== undefined && s.outputTokens !== undefined ? s.inputTokens + s.outputTokens : s.total),
    },
    cost: { total: sum(s => s.cost), currency: 'USD' as const },
  };
}
