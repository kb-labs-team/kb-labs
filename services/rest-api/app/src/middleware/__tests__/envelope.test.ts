import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import type { RestApiConfig } from '@kb-labs/rest-api-core';

const mockLoggerError = vi.hoisted(() => vi.fn());
vi.mock('@kb-labs/core-runtime', () => ({
  platform: {
    logger: {
      trace() {},
      debug() {},
      info() {},
      warn() {},
      error: mockLoggerError,
      fatal() {},
      child() {
        return this;
      },
    },
  },
}));

import { registerEnvelopeMiddleware } from '../envelope.js';

describe('registerEnvelopeMiddleware error stack stripping', () => {
  // case: S-141.4
  it('keeps producerStack in server logs while stripping stack-trace cause from HTTP responses', async () => {
    mockLoggerError.mockClear();
    const server = Fastify();
    registerEnvelopeMiddleware(server, { apiVersion: '1.0.0' } as RestApiConfig);

    const stackCause = 'Error: boom\n    at secretHandler (file:///srv/app/secret.js:42:7)';
    server.get('/fail-stack', async (_request, reply) => {
      reply.code(500);
      return {
        ok: false,
        error: {
          code: 'KB_RUNTIME_INPUT_INVALID',
          message: 'Command failure',
          cause: stackCause,
        },
      };
    });

    server.get('/fail-plain-cause', async (_request, reply) => {
      reply.code(400);
      return {
        ok: false,
        error: {
          code: 'KB_RUNTIME_INPUT_INVALID',
          message: 'Bad input',
          cause: 'missing required field',
        },
      };
    });

    const stackResponse = await server.inject({ method: 'GET', url: '/fail-stack' });
    expect(stackResponse.statusCode).toBe(400);
    const stackBody = stackResponse.json() as { ok: false; error: Record<string, unknown> };
    expect(stackBody.ok).toBe(false);
    expect(stackBody.error).not.toHaveProperty('cause');
    expect(mockLoggerError).toHaveBeenCalledWith(
      'Request error',
      expect.any(Error),
      expect.objectContaining({
        producerStack: stackCause,
      }),
    );

    const plainResponse = await server.inject({ method: 'GET', url: '/fail-plain-cause' });
    expect(plainResponse.statusCode).toBe(400);
    const plainBody = plainResponse.json() as { ok: false; error: Record<string, unknown> };
    expect(plainBody.ok).toBe(false);
    expect(plainBody.error.cause).toBe('missing required field');

    await server.close();
  });
});
