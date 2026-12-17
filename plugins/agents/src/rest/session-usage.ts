import type { AgentEvent } from '../contracts/index.js';
import type { UsageRecord } from '../core/planning/context-history.js';

export function eventUsage(events: AgentEvent[]): UsageRecord[] {
  return events.flatMap(event => event.type === 'llm:end' && !event.metadata?.inheritedFromSessionId ? [{
    category: event.parentAgentId ? 'child' as const : 'main' as const,
    runId: event.runId,
    inputTokens: event.data.promptTokens ?? null,
    outputTokens: event.data.completionTokens ?? null,
    cachedTokens: event.data.cachedTokens ?? null,
    costUsd: event.data.costUsd ?? null,
  }] : []);
}

export function summarizeUsage(records: UsageRecord[]) {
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
  };
}
