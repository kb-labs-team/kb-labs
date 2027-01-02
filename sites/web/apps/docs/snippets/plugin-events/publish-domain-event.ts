import { defineCommand, defineManifest, useQuotas } from '@kb-labs/sdk';

export const publishNotesCommand = defineCommand({
  id: 'release-notes:publish',
  description: 'Publish release notes and emit a durable domain event',
  handler: {
    async execute(ctx) {
      const quotas = useQuotas();
      if (quotas) {
        const status = await quotas.getStatus({ resource: 'llm' });
        ctx.ui.info(`Caller quota scope: ${status?.items.length ?? 0} active meter(s)`);
      }

      await ctx.api.events.publish({
        type: 'release-notes.published',
        version: 1,
        requestKey: 'notes-v1',
        data: {
          tag: 'v0.4.0',
          draft: false,
        },
      });
      return { exitCode: 0 };
    },
  },
});

export const eventsManifest = defineManifest({
  schema: 'kb.plugin/3',
  id: '@acme/release-notes',
  version: '0.1.0',
  permissions: {
    platform: {
      events: {
        publish: ['release-notes.*'],
      },
    },
  },
  exports: {
    events: [
      {
        type: 'release-notes.published',
        version: 1,
        granularity: 'primary',
        titleKey: 'events.published.title',
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['tag', 'draft'],
          properties: {
            tag: { type: 'string', minLength: 1 },
            draft: { type: 'boolean' },
          },
        },
        correlationKey: '/tag',
        idempotencyFields: ['/tag'],
      },
    ],
  },
});
