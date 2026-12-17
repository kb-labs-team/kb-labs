import { defineFlags } from '@kb-labs/sdk';

export const overviewFlags = defineFlags({
  json: { type: 'boolean', description: 'Output JSON', default: false },
});
export const eventsFlags = defineFlags({
  type: { type: 'string', description: 'Filter by event type' },
  source: { type: 'string', description: 'Filter by source product' },
  actor: { type: 'string', description: 'Filter by actor' },
  from: { type: 'string', description: 'Inclusive ISO start timestamp' },
  to: { type: 'string', description: 'Inclusive ISO end timestamp' },
  limit: { type: 'number', description: 'Number of events, from 1 to 100', default: 100 },
  offset: { type: 'number', description: 'Number of events to skip', default: 0 },
  json: { type: 'boolean', description: 'Output JSON', default: false },
});
