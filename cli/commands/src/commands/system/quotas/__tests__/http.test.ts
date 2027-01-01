import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createErrorEnvelope, ErrorEnvelopeError } from '@kb-labs/core-platform';
import { noopTraceContext, noopUI } from '@kb-labs/plugin-contracts';
import type { SystemCommandContext } from '@kb-labs/shared-command-kit';

const gatewayApiFetch = vi.hoisted(() => vi.fn());
const resolveActiveGateway = vi.hoisted(() => vi.fn());

vi.mock('@kb-labs/sdk/gateway', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@kb-labs/sdk/gateway')>()),
  gatewayApiFetch,
}));

vi.mock('@kb-labs/cli-runtime/gateway', () => ({
  resolveActiveGateway,
}));

import { createQuotasClient, failInvalidInput, rethrowQuotasError, scopeBasePath } from '../http.js';

function makeCtx(): SystemCommandContext {
  return {
    host: 'cli',
    requestId: 'quotas-http-test',
    pluginId: '@kb-labs/system',
    pluginVersion: '1.0.0',
    cwd: '/repo',
    ui: { ...noopUI },
    platform: {},
    runtime: { fs: {}, fetch: vi.fn(), env: vi.fn() },
    api: {},
    hostContext: { host: 'cli', binaryName: 'kb', argv: [], flags: {} },
    trace: noopTraceContext,
  } as unknown as SystemCommandContext;
}

describe('quotas HTTP helpers', () => {
  beforeEach(() => {
    gatewayApiFetch.mockReset();
    resolveActiveGateway.mockReset().mockResolvedValue({
      gatewayUrl: 'http://127.0.0.1:4123',
      platformRoot: '/platform-root',
    });
  });

  it('builds admin and encoded project base paths', () => {
    expect(scopeBasePath(undefined)).toBe('/api/v1/admin/quotas');
    expect(scopeBasePath('proj/alpha beta')).toBe('/api/v1/projects/proj%2Falpha%20beta/quotas');
  });

  it('throws KB_RUNTIME_INPUT_INVALID from failInvalidInput', () => {
    let caught: unknown;
    try {
      failInvalidInput('Bad limit', 'Use $25');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught).toMatchObject({
      code: 'KB_RUNTIME_INPUT_INVALID',
      message: 'Bad limit',
      hint: 'Use $25',
    });
  });

  it('preserves ErrorEnvelopeError and wraps generic errors in rethrowQuotasError', () => {
    const envelope = createErrorEnvelope('KB_AUTH_FORBIDDEN', { details: { permission: 'quotas:write' } });
    const envError = new ErrorEnvelopeError(envelope);

    expect(() => rethrowQuotasError(envError, 'http://127.0.0.1:4123', 'fallback')).toThrow(envError);
    expect(() => rethrowQuotasError(new Error('ECONNREFUSED'), 'http://127.0.0.1:4123', 'Start gateway'))
      .toThrow('Quota request to http://127.0.0.1:4123 failed: ECONNREFUSED');
  });

  it('sends JSON headers for POST bodies, handles 204 fallback, and surfaces error envelopes', async () => {
    const client = await createQuotasClient(makeCtx());
    expect(client.gateway.gatewayUrl).toBe('http://127.0.0.1:4123');

    gatewayApiFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, data: { value: 42 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const created = await client.request<{ value: number }>('/api/v1/admin/quotas', {
      method: 'POST',
      body: { metric: 'llm.tokens' },
      operation: 'Create quota',
    });
    expect(created).toEqual({ value: 42 });
    expect(gatewayApiFetch).toHaveBeenCalledWith(
      'http://127.0.0.1:4123/api/v1/admin/quotas',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ metric: 'llm.tokens' }),
      },
      expect.objectContaining({ gatewayUrl: 'http://127.0.0.1:4123' }),
      'either',
    );

    gatewayApiFetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
    const deleted = await client.request<{ deleted: boolean }>('/api/v1/admin/quotas/pol-1', {
      method: 'DELETE',
      operation: 'Delete quota',
      emptySuccessFallback: { deleted: true },
    });
    expect(deleted).toEqual({ deleted: true });

    const forbidden = createErrorEnvelope('KB_AUTH_FORBIDDEN', { details: { permission: 'quotas:write' } });
    gatewayApiFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: false, error: forbidden }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await expect(
      client.request('/api/v1/admin/quotas', { operation: 'Quota read' }),
    ).rejects.toMatchObject({
      name: 'ErrorEnvelopeError',
      envelope: { code: 'KB_AUTH_FORBIDDEN' },
    });
  });
});
