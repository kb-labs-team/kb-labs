/**
 * Shared Gateway HTTP client and ADR-0049 error envelope bridge for `kb quotas`.
 */

import { ErrorEnvelopeError, type CliGatewayTarget } from '@kb-labs/core-platform';
import { resolveActiveGateway } from '@kb-labs/cli-runtime/gateway';
import { gatewayApiFetch, readGatewaySuccessData } from '@kb-labs/sdk/gateway';
import { getContextCwd } from '@kb-labs/shared-cli-ui';
import {
  throwSystemCataloguedFailure,
  throwSystemCommandError,
  type SystemCommandContext,
} from '@kb-labs/shared-command-kit';

export interface QuotasHttpClient {
  gateway: CliGatewayTarget;
  request<T>(path: string, opts?: {
    method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
    headers?: Record<string, string>;
    body?: Record<string, unknown>;
    operation: string;
    emptySuccessFallback?: T;
  }): Promise<T>;
}

export function failInvalidInput(message: string, hint: string): never {
  throwSystemCataloguedFailure({
    code: 'KB_RUNTIME_INPUT_INVALID',
    message,
    hint,
  });
}

export function rethrowQuotasError(error: unknown, gatewayUrl: string, fallbackHint: string): never {
  if (error instanceof ErrorEnvelopeError) {
    throw error;
  }
  const message = error instanceof Error ? error.message : String(error);
  throwSystemCommandError(`Quota request to ${gatewayUrl} failed: ${message}`, fallbackHint);
}

export async function createQuotasClient(ctx: SystemCommandContext): Promise<QuotasHttpClient> {
  const gateway = await resolveActiveGateway({ cwd: getContextCwd(ctx), env: process.env });

  return {
    gateway,
    async request<T>(path: string, opts: {
      method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
      headers?: Record<string, string>;
      body?: Record<string, unknown>;
      operation: string;
      emptySuccessFallback?: T;
    }): Promise<T> {
      const method = opts.method ?? 'GET';
      const url = `${gateway.gatewayUrl}${path}`;
      const headers: Record<string, string> = {
        ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
        ...(opts.headers ?? {}),
      };
      const response = await gatewayApiFetch(url, {
        method,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
        ...(opts.body ? { body: JSON.stringify(opts.body) } : {}),
      }, gateway, 'either');

      if (response.status === 204 && opts.emptySuccessFallback !== undefined) {
        return opts.emptySuccessFallback;
      }

      return readGatewaySuccessData<T>(response, {
        operation: opts.operation,
        gatewayUrl: gateway.gatewayUrl,
      });
    },
  };
}

export function scopeBasePath(projectId: string | undefined): string {
  return projectId
    ? `/api/v1/projects/${encodeURIComponent(projectId)}/quotas`
    : '/api/v1/admin/quotas';
}
