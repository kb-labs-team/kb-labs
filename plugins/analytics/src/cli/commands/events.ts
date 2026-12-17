import { defineCommand, type CLIInput, type PluginCommandContextV3 } from '@kb-labs/sdk';
import { getProjectEvents } from '../../project-analytics.js';
import type { eventsFlags } from './project-flags.js';

export default defineCommand({
  id: 'analytics:events',
  description: 'Browse project event summaries',
  handler: {
    async execute(ctx: PluginCommandContextV3, input: CLIInput<typeof eventsFlags.infer>) {
      const { type, source, actor, from, to, limit, offset, json } = input.flags;
      const events = await getProjectEvents(ctx, { type, source, actor, from, to, limit, offset });
      if (!json) {
        ctx.ui?.info?.(events.events.map(event => `${event.ts}  ${event.type}  ${event.source.product}`).join('\n') || 'No matching events');
      }
      return events;
    },
  },
});
