/**
 * @module Telemetry Ingestion — unified event collection endpoint.
 *
 * Exposes `POST /telemetry/v1/ingest` for external products to send events.
 * Events are written to platform analytics via IAnalytics.track().
 * Auth required — tenantId extracted from auth context.
 */
import type { FastifyInstance } from 'fastify';
import { platform } from '@kb-labs/core-runtime';
import { createErrorEnvelope, type ILogger } from '@kb-labs/core-platform';
import type { PlatformAppsStore } from '@kb-labs/gateway-auth';
import { sendAuthError } from '../auth/error-response.js';
import {
  TelemetryIngestRequestSchema,
  type TelemetryIngestResponse,
} from '@kb-labs/gateway-contracts';

export interface TelemetryRouteOptions {
  platformApps?: PlatformAppsStore;
  resolveProjectResidency?: (
    projectId: string,
    namespaceId: string,
  ) => Promise<'local-only' | 'prefer-local' | 'prefer-cloud' | undefined>;
}

/**
 * Register telemetry ingestion routes on the given Fastify scope.
 * The scope is expected to have the auth middleware already applied.
 */
export function registerTelemetryRoutes(
  app: FastifyInstance,
  logger: ILogger,
  options?: TelemetryRouteOptions,
): void {
  app.post('/telemetry/v1/ingest', { config: { uxFixture: { validResult: 'error-envelope' }, authScope: 'project' }, schema: { tags: ['Telemetry'], summary: 'Ingest telemetry events', querystring: { type: 'object', properties: {}, additionalProperties: false }, body: { type: 'object', properties: { projectId: { type: 'string', minLength: 1 }, events: { type: 'array', minItems: 1, maxItems: 500, items: { type: 'object', properties: { source: { type: 'string', minLength: 1, maxLength: 128 }, type: { type: 'string', minLength: 1, maxLength: 256 }, timestamp: { type: 'string', format: 'date-time' }, payload: { type: 'object', additionalProperties: {} }, tags: { type: 'object', additionalProperties: { type: 'string' } } }, required: ['source', 'type'], additionalProperties: false } } }, required: ['events'], additionalProperties: false }, response: { 200: { type: 'object', properties: { accepted: { type: 'integer' }, rejected: { type: 'integer' }, errors: { type: 'array', items: { type: 'object', properties: { index: { type: 'integer' }, message: { type: 'string' } }, required: ['index', 'message'] } } }, required: ['accepted', 'rejected'] }, 422: { type: 'object', properties: { accepted: { type: 'integer' }, rejected: { type: 'integer' }, errors: { type: 'array', items: { type: 'object', properties: { index: { type: 'integer' }, message: { type: 'string' } }, required: ['index', 'message'] } } }, required: ['accepted', 'rejected'] }, 400: { type: 'object' }, 401: { type: 'object' }, 409: { type: 'object', additionalProperties: true }, 503: { type: 'object' } } } }, async (request, reply) => {
    const auth = request.authContext;
    if (!auth) {
      return sendAuthError(reply, 401);
    }
    if (auth.source === 'platform-app') {
      const appId = auth.appId ?? auth.userId;
      const appRecord = await options?.platformApps?.findActiveById(appId, auth.namespaceId);
      if (!appRecord) {
        return sendAuthError(reply, 401, undefined, 'Platform app credential is invalid or revoked.');
      }
      if (!appRecord.manifestPermissions?.platform?.analytics) {
        return sendAuthError(reply, 403, 'platform.analytics', 'Platform app does not have analytics permission.');
      }
    }

    const parsed = TelemetryIngestRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'Bad Request',
        issues: parsed.error.issues,
      });
    }

    const { events } = parsed.data;
    if (options?.resolveProjectResidency) {
      const candidateProjectIds = new Set<string>();
      if (typeof auth.projectId === 'string' && auth.projectId.trim() !== '') {
        candidateProjectIds.add(auth.projectId.trim());
      }
      const rawBody =
        typeof request.body === 'object' && request.body !== null && !Array.isArray(request.body)
          ? (request.body as Record<string, unknown>)
          : undefined;
      if (typeof rawBody?.projectId === 'string' && rawBody.projectId.trim() !== '') {
        candidateProjectIds.add(rawBody.projectId.trim());
      }
      const headerProjectId = request.headers['x-kb-project-id'];
      if (typeof headerProjectId === 'string' && headerProjectId.trim() !== '') {
        candidateProjectIds.add(headerProjectId.trim());
      }
      for (const event of events) {
        if (typeof event.tags?.projectId === 'string' && event.tags.projectId.trim() !== '') {
          candidateProjectIds.add(event.tags.projectId.trim());
        }
        const payloadProjectId = event.payload?.projectId;
        if (typeof payloadProjectId === 'string' && payloadProjectId.trim() !== '') {
          candidateProjectIds.add(payloadProjectId.trim());
        }
      }
      for (const projectId of candidateProjectIds) {
        const residency = await options.resolveProjectResidency(projectId, auth.namespaceId);
        if (residency === 'local-only') {
          return reply.code(409).send({
            ok: false,
            error: createErrorEnvelope('KB_CONFIG_CONFLICT', {
              correlationId: String(request.id),
              details: { path: `projects/${projectId}/executionResidency` },
              message: `Project "${projectId}" is locked to local-only residency; cloud telemetry ingest is refused.`,
            }),
          });
        }
      }
    }

    const analytics = platform.analytics;
    if (!analytics) {
      return reply.code(503).send({
        error: 'Analytics adapter not configured',
      });
    }
    let accepted = 0;
    let rejected = 0;
    const errors: Array<{ index: number; message: string }> = [];

    for (let i = 0; i < events.length; i++) {
      const event = events[i]!;
      try {
        await analytics.track(event.type, {
          // Tags as flat properties for indexing
          ...event.tags,
          // Free-form payload
          ...event.payload,
          // Authenticated source attribution always overrides caller-supplied keys
          _source: event.source,
          _tenantId: auth.namespaceId,
          _ts: event.timestamp ?? new Date().toISOString(),
        });
        accepted++;
      } catch (err) {
        rejected++;
        const message = err instanceof Error ? err.message : String(err);
        errors.push({ index: i, message });
        logger.warn('Telemetry event rejected', {
          index: i,
          type: event.type,
          source: event.source,
          error: message,
        });
      }
    }

    logger.info('Telemetry ingest', {
      tenantId: auth.namespaceId,
      accepted,
      rejected,
      totalEvents: events.length,
    });

    const response: TelemetryIngestResponse = {
      accepted,
      rejected,
      ...(errors.length > 0 ? { errors } : {}),
    };

    return reply.code(accepted > 0 ? 200 : 422).send(response);
  });
}
