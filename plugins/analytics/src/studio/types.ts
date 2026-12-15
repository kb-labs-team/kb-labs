import type { EventsStats } from '@kb-labs/sdk/adapters';
import type { LlmReport } from '../report.js';

export interface Overview {
  stats: EventsStats;
  llm: LlmReport['current'];
  embeddings: LlmReport['current'];
  eventTrends: { current: Array<{ type: string; count: number; isNew: boolean }>; previous: Array<{ type: string; count: number }> };
}
