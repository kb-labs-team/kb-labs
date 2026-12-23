import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { PERMISSIONS, permissionSetAllows } from '@kb-labs/core-contracts';
import { sendAuthError } from '../auth/error-response.js';

interface AdminRouteOptions {
  platformConfig: Record<string, unknown> | undefined;
  executionMode: string;
  getDocument: () => { paths?: Record<string, unknown> };
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

// Only these scalar options may be displayed. Other values, including nested
// objects and strings, can contain credentials or connection information.
const SAFE_NUMERIC_OPTIONS = new Set(['timeoutMs', 'maxRetries', 'maxConnections', 'batchSize', 'maxSize', 'flushInterval']);
const SAFE_BOOLEAN_OPTIONS = new Set(['enabled', 'streaming']);
const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'trace']);

function configSnapshot(config: Record<string, unknown> | undefined, executionMode: string) {
  const platform = record(config?.platform);
  const adapters: Record<string, string | string[] | null> = {};
  const packageName = /^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9._-]+)*$/;
  for (const [slot, binding] of Object.entries(record(platform.adapters))) {
    if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(slot)) { continue; }
    if (binding === null || (typeof binding === 'string' && binding.length <= 214 && packageName.test(binding))) {
      adapters[slot] = binding;
    } else if (Array.isArray(binding) && binding.every((item): item is string =>
      typeof item === 'string' && item.length <= 214 && packageName.test(item))) {
      adapters[slot] = binding;
    }
  }

  const adapterOptions: Record<string, Record<string, number | boolean | string>> = {};
  const redacted: string[] = [];
  const options = { ...record(platform.adapterOptions), ...record(config?.adapterOptions) };
  for (const [slot, value] of Object.entries(options)) {
    if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(slot)) { continue; }
    for (const [key, option] of Object.entries(record(value))) {
      if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(key)) { continue; }
      const safeModel = slot === 'llm' && key === 'model' && typeof option === 'string'
        && /^[a-z][a-z0-9._-]{0,63}$/.test(option) && !/^(?:sk-|key-|token-)/i.test(option);
      const safeLevel = slot === 'logger' && key === 'level'
        && typeof option === 'string' && ['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'].includes(option);
      if ((SAFE_NUMERIC_OPTIONS.has(key) && typeof option === 'number' && Number.isFinite(option) && option >= 0)
        || (SAFE_BOOLEAN_OPTIONS.has(key) && typeof option === 'boolean') || safeModel || safeLevel) {
        if (typeof option !== 'number' && typeof option !== 'boolean' && typeof option !== 'string') { continue; }
        (adapterOptions[slot] ??= {})[key] = option;
      } else {
        redacted.push(`${slot}.${key}`);
      }
    }
  }
  return {
    schema: 'kb.platform.config/1',
    ts: new Date().toISOString(),
    adapters,
    adapterOptions,
    execution: { mode: executionMode },
    redacted: redacted.sort(),
  };
}

function authorize(request: FastifyRequest, reply: FastifyReply) {
  if (!request.authContext) { return sendAuthError(reply, 401); }
  if (!permissionSetAllows(request.authContext.permissions, PERMISSIONS.PLATFORM_SETTINGS_READ)) {
    return sendAuthError(reply, 403, PERMISSIONS.PLATFORM_SETTINGS_READ);
  }
  return undefined;
}

export function registerGatewayAdminRoutes(app: FastifyInstance, options: AdminRouteOptions): void {
  app.get('/api/v1/admin/platform/config', {
    schema: {
      tags: ['Administration'],
      summary: 'Read safe installation platform configuration',
      querystring: { type: 'object', additionalProperties: false },
      response: { 200: {
        type: 'object',
        properties: {
          schema: { type: 'string' }, ts: { type: 'string' },
          adapters: { type: 'object', additionalProperties: true },
          adapterOptions: { type: 'object', additionalProperties: true },
          execution: { type: 'object', properties: { mode: { type: 'string' } }, required: ['mode'] },
          redacted: { type: 'array', items: { type: 'string' } },
        },
        required: ['schema', 'ts', 'adapters', 'adapterOptions', 'execution', 'redacted'],
      } },
    },
  }, async (request, reply) => {
    const denied = authorize(request, reply);
    if (denied) { return denied; }
    return configSnapshot(options.platformConfig, options.executionMode);
  });

  app.get('/api/v1/admin/routes', {
    schema: {
      tags: ['Administration'],
      summary: 'List documented Gateway API routes',
      querystring: { type: 'object', additionalProperties: false },
      response: { 200: {
        type: 'object',
        properties: {
          schema: { type: 'string' }, ts: { type: 'string' }, count: { type: 'number' },
          routes: { type: 'array', items: {
            type: 'object', properties: { method: { type: 'string' }, url: { type: 'string' } },
            required: ['method', 'url'],
          } },
        },
        required: ['schema', 'ts', 'count', 'routes'],
      } },
    },
  }, async (request, reply) => {
    const denied = authorize(request, reply);
    if (denied) { return denied; }
    const routes = Object.entries(options.getDocument().paths ?? {})
      .flatMap(([url, operations]) => Object.keys(record(operations))
        .filter((method) => HTTP_METHODS.has(method))
        .map((method) => ({ method: method.toUpperCase(), url })))
      .sort((a, b) => a.url.localeCompare(b.url) || a.method.localeCompare(b.method));
    return { schema: 'kb.routes/1', ts: new Date().toISOString(), count: routes.length, routes };
  });
}
