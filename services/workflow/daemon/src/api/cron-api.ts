import type { FastifyInstance } from 'fastify';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import type { ILogger } from '@kb-labs/core-platform';
import type { OperationObserver } from '@kb-labs/shared-http';
import type { WorkflowHostService } from '../host/workflow-host-service.js';
import { CronMutationRefusedError } from '../cron-discovery.js';
import { requireWorkflowPermission } from './auth-guard.js';
import { fail, ok } from './response.js';

interface CronIdParams { id: string }

export interface CronAPIOptions {
  server: FastifyInstance;
  hostService: WorkflowHostService;
  logger: ILogger;
  observability: OperationObserver;
  projectId?: string;
}

export function registerCronAPI(options: CronAPIOptions): void {
  const { server, hostService, logger, observability, projectId } = options;

  server.get('/api/v1/crons', { schema: { tags: ['Cron'], summary: 'List project and plugin crons' } }, async (request, reply) => {
    const identity = requireWorkflowPermission(request.headers, reply, PERMISSIONS.WORKFLOWS_READ, { projectId });
    if (!identity) { return; }
    const tenantId = identity.kind === 'identity' ? identity.auth.namespaceId : undefined;
    try {
      return ok(await observability.observeOperation('workflow.cron.list', () =>
        Promise.resolve(tenantId !== undefined ? hostService.listCron(tenantId) : hostService.listCron()),
      ));
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to list crons';
      if (message === 'Cron scheduler not available') { return fail(reply, { code: 'KB_RUNTIME_CRON_SCHEDULER_UNAVAILABLE', message: message }); }
      logger.error('Failed to list crons', error instanceof Error ? error : undefined);
      return fail(reply, { code: 'KB_RUNTIME_CRON_LIST_FAILED', message: message });
    }
  });

  for (const [action, enabled] of [['enable', true], ['disable', false]] as const) {
    server.post<{ Params: CronIdParams }>(
      `/api/v1/crons/:id/${action}`,
      { schema: { tags: ['Cron'], summary: `${action} a project cron` } },
      async (request, reply) => {
        const identity = requireWorkflowPermission(request.headers, reply, PERMISSIONS.WORKFLOWS_WRITE, { projectId });
        if (!identity) { return; }
        const tenantId = identity.kind === 'identity' ? identity.auth.namespaceId : undefined;
        try {
          const data = await observability.observeOperation(`workflow.cron.${action}`, () =>
            tenantId !== undefined
              ? hostService.setCronEnabled(request.params.id, enabled, tenantId)
              : hostService.setCronEnabled(request.params.id, enabled));
          return ok(data);
        } catch (error) {
          if (error instanceof CronMutationRefusedError) { return fail(reply, { code: error.code, message: error.message }); }
          const message = error instanceof Error ? error.message : `Failed to ${action} cron`;
          if (message.startsWith('Cron not found:')) { return fail(reply, { code: 'KB_RUNTIME_CRON_NOT_FOUND', message: message }); }
          logger.error(`Failed to ${action} cron`, error instanceof Error ? error : undefined);
          return fail(reply, { code: 'KB_RUNTIME_CRON_MUTATION_FAILED', message: message });
        }
      },
    );
  }
}
