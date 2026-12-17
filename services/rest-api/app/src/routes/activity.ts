import type { FastifyInstance } from 'fastify';
import {
  ACTIVITY_OPERATIONS, ActivityError, activityErrorEnvelope,
  createErrorEnvelope, getCatalogEntry, type IDocumentDatabase, type IConfig, type IServiceTransport, isErrorCode,
} from '@kb-labs/core-platform';
import { createUxFailureResult, createUxSuccessResult } from '@kb-labs/core-platform/ux-result';
import { createSurfaceActivityService } from '@kb-labs/shared-daemon';
import { activityIdentity, readForwardedIdentity } from '@kb-labs/gateway-contracts';

/** Register the project-runtime Activity endpoint behind Gateway identity verification. */
export async function registerProjectActivityRoutes(
  app: Pick<FastifyInstance, 'post'>,
  options: { projectId?: string; documentDatabase: IDocumentDatabase; config?: IConfig; transport?: IServiceTransport; manifests?: readonly import('@kb-labs/plugin-contracts').ServiceManifest[] },
): Promise<void> {
  const service = await createSurfaceActivityService({ docs: options.documentDatabase, config: options.config,
    transport: options.transport, manifests: options.manifests });
  app.post<{ Params: { operation: string } }>('/api/v1/activity/:operation', {
    config: { ux: 'raw' }, bodyLimit: 256 * 1024,
  }, async (request, reply) => {
    const identity = readForwardedIdentity(request.headers, process.env.GATEWAY_INTERNAL_SECRET);
    if (!options.projectId || request.headers['x-kb-project-id'] !== options.projectId || identity.kind !== 'identity') {
      return reply.code(401).send(createUxFailureResult(createErrorEnvelope('KB_AUTH_REQUIRED', {
        correlationId: String(request.id),
        hint: 'Run `kb auth login --help` to configure Gateway authentication, then retry.',
      })));
    }
    const operation = ACTIVITY_OPERATIONS.find(op => op === request.params.operation);
    if (!operation) {
      return reply.code(400).send(createUxFailureResult(createErrorEnvelope('KB_ACTIVITY_INVALID_INPUT', {
        correlationId: String(request.id),
      })));
    }
    try {
      const result = await service.execute(activityIdentity(identity.auth, options.projectId), operation, request.body);
      return reply.send(createUxSuccessResult(result));
    } catch (error) {
      if (!(error instanceof ActivityError)) { throw error; }
      const envelope = activityErrorEnvelope(error, String(request.id));
      const status = isErrorCode(envelope.code) ? getCatalogEntry(envelope.code)?.httpStatus ?? 500 : 500;
      return reply.code(status).send(createUxFailureResult(envelope));
    }
  });
}
