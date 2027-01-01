import type { AgentEvent } from '../contracts/index.js';
import type { UsageRecord } from '../core/planning/context-history.js';

import { vendorUsage } from '../backends/usage.js';

interface Measurement extends UsageRecord {
  granularity?: 'request' | 'turn';
  durationMs?: number;
  model?: string;
  sessionSeq?: number;
}

export function eventUsage(events: AgentEvent[]): Measurement[] {
  const records: Measurement[] = [];
  for (const event of events) {
    if (event.metadata?.inheritedFromSessionId) { continue; }
    const category = event.parentAgentId ? 'child' : 'main';
    if (event.type === 'llm:end') {
      records.push({
        category, runId: event.runId, granularity: 'request', sessionSeq: event.sessionSeq,
        model: event.data.model, durationMs: event.data.durationMs,
        inputTokens: event.data.promptTokens ?? null,
        outputTokens: event.data.completionTokens ?? null,
        cachedTokens: event.data.cachedTokens ?? null,
        costUsd: event.data.costUsd ?? null,
      });
    } else if (event.type === 'agent:end' && event.metadata?.backendId === 'codex') {
      const usage = vendorUsage(event.metadata.usage);
      records.push({
        category, runId: event.runId, granularity: 'turn', sessionSeq: event.sessionSeq,
        inputTokens: usage.inputTokens ?? null, outputTokens: usage.outputTokens ?? null,
        cachedTokens: usage.cachedInputTokens ?? null, costUsd: null,
      });
    }
  }
  return records;
}

export function summarizeUsage(records: Measurement[]) {
  const aggregate = (items: UsageRecord[]) => {
    const sum = (key: 'inputTokens' | 'outputTokens' | 'cachedTokens' | 'costUsd'): number | null => {
      if (!items.length || items.some(item => item[key] === null)) { return null; }
      return items.reduce((total, item) => total + (item[key] ?? 0), 0);
    };
    return { inputTokens: sum('inputTokens'), outputTokens: sum('outputTokens'),
      cachedTokens: sum('cachedTokens'), costUsd: sum('costUsd') };
  };
  return {
    categories: {
      main: aggregate(records.filter(item => item.category === 'main')),
      child: aggregate(records.filter(item => item.category === 'child')),
      safety: aggregate(records.filter(item => item.category === 'safety')),
      compaction: aggregate(records.filter(item => item.category === 'compaction')),
    },
    totals: aggregate(records),
    measurements: records.map(({ category, runId, granularity, model, sessionSeq, durationMs,
      inputTokens, outputTokens, cachedTokens, costUsd }) => ({
      category, runId, granularity, model, sessionSeq, durationMs, inputTokens, outputTokens, cachedTokens, costUsd,
    })),
  };
}
