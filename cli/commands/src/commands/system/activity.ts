import { defineSystemCommand, defineSystemCommandGroup, throwSystemCataloguedError, throwSystemCataloguedFailure } from '@kb-labs/shared-command-kit';
import { ACTIVITY_OPERATIONS, ActivityError, activityErrorEnvelope, type IServiceTransport } from '@kb-labs/core-platform';
import { platform } from '@kb-labs/core-runtime';
import { createSurfaceActivityService } from '@kb-labs/shared-daemon';
import { activityInputSchema, localActivityIdentity } from '@kb-labs/gateway-contracts';
import { gatewayApiFetch } from '@kb-labs/sdk/gateway';

export const activityGroup = defineSystemCommandGroup('activity', 'Publish and observe project activity', []);

for (const operation of ACTIVITY_OPERATIONS) {
  const name = operation.slice('activity.'.length).replaceAll('.', '-');
  const schema = activityInputSchema(operation);
  const optionalInput = ['activity.snapshot', 'activity.interaction.pull', 'activity.control.pull',
    'activity.subscriptions', 'activity.notifications', 'activity.cleanup'].includes(operation);
  activityGroup.commands.push(defineSystemCommand({
    name,
    scope: 'project',
    category: 'activity',
    description: `Run ${operation} for the current project`,
    examples: operation === 'activity.create'
      ? [`kb activity create --input '{"source":"release","title":"Prepare release","requestKey":"release-1"}' --json`]
      : operation === 'activity.read'
        ? [`kb activity read --input '{"id":"activity-id"}' --json`]
        : operation === 'activity.snapshot'
          ? [`kb activity snapshot --input '{"view":"history","pageSize":20}' --json`]
          : [],
    jsonTest: { noSafeValidPath: 'Requires an explicitly supplied Activity input.' },
    flags: {
      input: { type: 'string', secret: true,
        description: `JSON input. Required fields: ${schema.required.join(', ') || 'none'}. Accepted fields: ${Object.keys(schema.properties).join(', ') || 'none'}.` },
      json: { type: 'boolean', description: 'Output machine-readable JSON' },
    },
    async handler(ctx, _argv, flags) {
      if (!ctx.projectId) {
        return throwSystemCataloguedFailure({ code: 'KB_ACTIVITY_UNAUTHENTICATED' });
      }
      let input: unknown;
      try {
        if (!flags.input && !optionalInput) {
          return throwSystemCataloguedFailure({ code: 'KB_ACTIVITY_INVALID_INPUT',
            message: 'Activity input is required.', hint: 'Review the command help for required JSON fields.' });
        }
        input = flags.input ? JSON.parse(flags.input) : operation === 'activity.snapshot' ? { view: 'live' } : {};
        const parentId = ctx.runtime.env('KB_ACTIVITY_ID');
        if (operation === 'activity.create' && parentId && input && typeof input === 'object' &&
            !Array.isArray(input) && !('parentId' in input)) {
          input = { ...input, parentId };
        }
      }
      catch { return throwSystemCataloguedFailure({ code: 'KB_ACTIVITY_INVALID_INPUT' }); }
      const rawConfig: unknown = await ctx.platform.config.getRawConfig();
      const raw = rawConfig && typeof rawConfig === 'object' && 'gateway' in rawConfig
        ? rawConfig.gateway as Record<string, unknown> | undefined : undefined;
      const access = raw?.access as Record<string, unknown> | undefined;
      try {
        let result: unknown;
        if (access?.mode === 'local') {
          // A running project runtime owns its installed reference registrations.
          // Activity links and the remaining operations can run without it.
          const gatewayUrl = ctx.runtime.env('KB_GATEWAY_URL');
          if (operation === 'activity.reference.resolve' && gatewayUrl) {
            try {
              const base = gatewayUrl.endsWith('/') ? gatewayUrl.slice(0, -1) : gatewayUrl;
              const response = await fetch(`${base}/api/v1/projects/${encodeURIComponent(ctx.projectId)}/rest/activity/${operation}`, {
                method: 'POST', headers: { 'content-type': 'application/json' },
                body: JSON.stringify(input), signal: AbortSignal.timeout(3000), redirect: 'error',
              });
              if (response.ok) {
                const envelope = await response.json() as { ok?: boolean; data?: unknown };
                if (envelope.ok && envelope.data !== undefined) { return envelope.data; }
              }
            } catch { /* The local service can still resolve Activity links. */ }
          }
          const service = await createSurfaceActivityService({
            docs: ctx.platform.documentDatabase, config: ctx.platform.config,
            transport: platform.getAdapter<IServiceTransport>('serviceTransport'),
          });
          result = await service.execute(localActivityIdentity(ctx.projectId), operation, input);
        } else {
          const gatewayUrl = ctx.runtime.env('KB_GATEWAY_URL');
          if (!gatewayUrl) { return throwSystemCataloguedFailure({ code: 'KB_ACTIVITY_UNAUTHENTICATED' }); }
          const response = await gatewayApiFetch(
            `${(gatewayUrl.endsWith('/') ? gatewayUrl.slice(0, -1) : gatewayUrl)}/api/v1/projects/${encodeURIComponent(ctx.projectId)}/rest/activity/${operation}`,
            { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) },
          );
          const envelope = await response.json() as { data: unknown };
          result = envelope.data;
        }
        return result;
      } catch (error) {
        if (error instanceof ActivityError) {
          return throwSystemCataloguedError(activityErrorEnvelope(error, ctx.requestId));
        }
        throw error;
      }
    },
    formatter(result, ctx) { ctx.ui?.info(JSON.stringify(result, null, 2)); },
  }));
}
