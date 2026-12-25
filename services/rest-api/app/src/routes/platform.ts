import { withUxErrorResponses } from './route-schema.js';
/**
 * @module @kb-labs/rest-api-app/routes/platform
 * Platform configuration endpoints
 */

import type { FastifyInstance } from 'fastify';
import type { RestApiConfig } from '@kb-labs/rest-api-core';
import type { PlatformConfigResponse, PlatformConfigPayload } from '@kb-labs/rest-api-contracts';
import { normalizeBasePath, resolvePaths } from './path-helpers';
import { loadEffectiveConfig } from '@kb-labs/core-config';
import { platform } from '@kb-labs/core-runtime';
import { restDomainOperationMetrics } from '../middleware/metrics.js';
import { requireRestOperator } from './operator-authorization.js';

/**
 * Sensitive keys to redact from adapterOptions
 */
const SENSITIVE_KEYS = [
  'apiKey',
  'secret',
  'password',
  'token',
  'key',
  'credentials',
  'auth',
  'dsn',
  'connectionString',
  'privateKey',
  'cookie',
  'bearer',
  'webhook',
];

/**
 * Recursively redact sensitive keys from an array
 */
function redactArray(
  items: unknown[],
  redacted: string[],
  path: string,
  redactStrings: boolean,
): unknown[] {
  return items.map((item, index) => {
    const itemPath = `${path}[${index}]`;
    if (redactStrings && typeof item === 'string') {
      redacted.push(itemPath);
      return '***REDACTED***';
    }
    if (Array.isArray(item)) {
      return redactArray(item, redacted, itemPath, redactStrings);
    }
    if (item !== null && typeof item === 'object') {
      return redactSensitiveData(item as Record<string, unknown>, redacted, itemPath);
    }
    return item;
  });
}

/**
 * Recursively redact sensitive keys from an object
 */
function redactSensitiveData(
  obj: Record<string, unknown>,
  redacted: string[] = [],
  path: string = ''
): Record<string, unknown> {
  const result: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(obj)) {
    const currentPath = path ? `${path}.${key}` : key;
    const lowerKey = key.toLowerCase();

    // Check if key contains sensitive patterns
    const isSensitive = SENSITIVE_KEYS.some(pattern => lowerKey.includes(pattern.toLowerCase()));

    if (isSensitive && typeof value === 'string') {
      result[key] = '***REDACTED***';
      redacted.push(currentPath);
    } else if (Array.isArray(value)) {
      result[key] = redactArray(value, redacted, currentPath, isSensitive);
    } else if (value !== null && typeof value === 'object') {
      result[key] = redactSensitiveData(value as Record<string, unknown>, redacted, currentPath);
    } else {
      result[key] = value;
    }
  }

  return result;
}

/**
 * Load the installed platform configuration layers.
 */
async function loadPlatformConfig(repoRoot: string): Promise<{
  adapters: Record<string, string | null>;
  adapterOptions: Record<string, unknown>;
  execution: { mode: string };
}> {
  try {
    const configResult = await loadEffectiveConfig({ platformRoot: repoRoot });

    if (!configResult || !configResult.data) {
      // Return empty/default values if config not found
      return {
        adapters: {},
        adapterOptions: {},
        execution: { mode: 'in-process' },
      };
    }

    const config = configResult.data as Record<string, unknown>;
    const configPlatform = (typeof config.platform === 'object' && config.platform !== null)
      ? config.platform as Record<string, unknown>
      : {} as Record<string, unknown>;

    return {
      adapters: (configPlatform.adapters ?? {}) as Record<string, string | null>,
      adapterOptions: (configPlatform.adapterOptions ?? {}) as Record<string, unknown>,
      execution: (configPlatform.execution ?? { mode: 'in-process' }) as { mode: string },
    };
  } catch (error) {
    // Return empty/default values on error
    return {
      adapters: {},
      adapterOptions: {},
      execution: { mode: 'in-process' },
    };
  }
}

/**
 * Register platform configuration routes
 */
export async function registerPlatformRoutes(
  fastify: FastifyInstance,
  config: RestApiConfig,
  repoRoot: string
): Promise<void> {
  const basePath = normalizeBasePath(config.basePath);
  const configPaths = resolvePaths(basePath, '/platform/config');

  for (const path of configPaths) {
    fastify.get(path, { schema: {
      querystring: { type: 'object', additionalProperties: false },
      response: withUxErrorResponses({ 200: { type: 'object', properties: { ok: { const: true }, data: { type: 'object', properties: { schema: { const: 'kb.platform.config/1' }, ts: { type: 'string', format: 'date-time' }, adapters: { type: 'object', additionalProperties: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }, { type: 'null' }] } }, adapterOptions: { type: 'object', additionalProperties: true }, execution: { type: 'object', properties: { mode: { type: 'string' } }, required: ['mode'], additionalProperties: false }, redacted: { type: 'array', items: { type: 'string' } } }, required: ['schema', 'ts', 'adapters', 'adapterOptions', 'execution', 'redacted'], additionalProperties: false } }, required: ['ok', 'data'], additionalProperties: false } }),
    } }, async (request, reply) => {
      const explicitLocal =
        process.env.KB_MCP_AUTH_MODE === 'local' && process.env.KB_SECURED_MODE !== 'true';
      const isForwardedPat =
        process.env.GATEWAY_INTERNAL_SECRET !== undefined &&
        request.headers['x-kb-auth-source'] === 'api-token';
      if ((!explicitLocal && process.env.GATEWAY_INTERNAL_SECRET) || isForwardedPat) {
        await requireRestOperator(request, reply);
        if (reply.sent) {
          return;
        }
      }
      try {
        const { adapters, adapterOptions, execution } = await restDomainOperationMetrics.observeOperation(
          'platform.config.get',
          () => loadPlatformConfig(repoRoot),
        );

        const redacted: string[] = [];
        const sanitizedOptions = redactSensitiveData(adapterOptions as Record<string, unknown>, redacted);

        const payload: PlatformConfigPayload = {
          schema: 'kb.platform.config/1',
          ts: new Date().toISOString(),
          adapters,
          adapterOptions: sanitizedOptions,
          execution,
          redacted,
        };

        const response: PlatformConfigResponse = {
          ok: true,
          data: payload,
        };

        return reply.send(response);
      } catch (error) {
        platform.logger.error('Failed to load platform config', error instanceof Error ? error : new Error(String(error)));
        return reply.code(500).send({
          ok: false,
          error: {
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to load platform configuration',
          },
        });
      }
    });
  }
}
