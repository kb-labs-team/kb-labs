import { defineFlags } from '@kb-labs/sdk';

export const reportFlags = defineFlags({
  resource: { type: 'string', description: 'Usage resource, llm or embeddings' },
  days: { type: 'number', description: 'Number of UTC calendar days, from 1 to 31', default: 7 },
  'end-date': { type: 'string', description: 'Inclusive UTC end date in YYYY-MM-DD format' },
  'run-id': { type: 'string', description: 'Restrict LLM usage to an agent run' },
  model: { type: 'string', description: 'Restrict the report to one model' },
  json: { type: 'boolean', description: 'Output JSON', default: false },
});
export type ReportFlags = typeof reportFlags.infer;
