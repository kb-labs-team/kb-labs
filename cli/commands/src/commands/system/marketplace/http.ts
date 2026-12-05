/**
 * HTTP client for marketplace service via Gateway.
 */

import { getHostServiceAddress, useEnv } from '@kb-labs/sdk';
import { createErrorEnvelope, ErrorEnvelopeError, type ErrorEnvelope } from '@kb-labs/core-platform/error-envelope';
import { gatewayApiFetch } from '@kb-labs/sdk/gateway';

const MARKETPLACE_PREFIX = '/api/v1/marketplace';
const FETCH_TIMEOUT_MS = 30_000;

class MarketplaceHttpError extends ErrorEnvelopeError {
  constructor(status: number, error: ErrorEnvelope) {
    const message = typeof error.message === 'string'
      ? error.message
      : `Marketplace request failed with HTTP ${status}`;
    super({
      ...error,
      code: typeof error.code === 'string' ? error.code : 'KB_RUNTIME_UNEXPECTED',
      message,
      hint: typeof error.hint === 'string'
        ? error.hint
        : 'Check the installed platform with "kb-create status" and retry the command.',
    });
    this.name = 'MarketplaceHttpError';
  }
}

function getBaseUrl(): string {
  const marketplaceUrl = useEnv('KB_MARKETPLACE_URL');
  if (marketplaceUrl) {
    return `${marketplaceUrl}${MARKETPLACE_PREFIX}`;
  }
  const gateway = getHostServiceAddress('gateway', {
    KB_GATEWAY_URL: useEnv('KB_GATEWAY_URL'),
  });
  return `${gateway}${MARKETPLACE_PREFIX}`;
}

async function request<T>(method: string, path: string, body?: Record<string, unknown>, params?: Record<string, string>): Promise<T> {
  const marketplaceOverride = useEnv('KB_MARKETPLACE_URL');
  const url = new URL(`${getBaseUrl()}${path}`);
  if (params) {
    for (const [key, value] of Object.entries(params)) { url.searchParams.set(key, value); }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
      const headers: Record<string, string> = {};
      if (body) { headers['Content-Type'] = 'application/json'; }
      const response = await gatewayApiFetch(url, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      }, marketplaceOverride
        ? { gatewayUrl: new URL(marketplaceOverride).origin }
        : undefined);
      if (!response.ok) {
        const error = await readMarketplaceError(response);
        if (response.status >= 500 && error.code === 'KB_RUNTIME_UNEXPECTED') {
          throw new MarketplaceHttpError(response.status, marketplaceUnavailableEnvelope(response.status, undefined, marketplaceServiceForPath(path)));
        }
        throw new MarketplaceHttpError(response.status, error);
      }
      if (response.status === 204) { return undefined as T; }
      return await response.json() as T;
  } catch (err) {
      if ((err as Error).name === 'AbortError') {
        throw new MarketplaceHttpError(503, marketplaceUnavailableEnvelope(undefined, `${FETCH_TIMEOUT_MS}ms`, marketplaceServiceForPath(path)));
      }
      const envelope = err !== null && typeof err === 'object' && 'envelope' in err
        ? err.envelope as Record<string, unknown>
        : undefined;
      const httpStatus = Number(envelope?.details && typeof envelope.details === 'object'
        ? (envelope.details as Record<string, unknown>).httpStatus
        : undefined);
      if (envelope?.code === 'KB_HOST_UNREACHABLE' && useEnv('KB_MARKETPLACE_URL')) {
        throw new MarketplaceHttpError(503, marketplaceUnavailableEnvelope(undefined, undefined, marketplaceServiceForPath(path)));
      }
      if (envelope?.code === 'KB_RUNTIME_UNEXPECTED' || (httpStatus >= 500 && envelope?.code === 'KB_RUNTIME_GATEWAY_PROTOCOL_FAILURE')) {
        throw new MarketplaceHttpError(Number.isFinite(httpStatus) ? httpStatus : 503, marketplaceUnavailableEnvelope(Number.isFinite(httpStatus) ? httpStatus : undefined, undefined, marketplaceServiceForPath(path)));
      }
      if (marketplaceOverride && err instanceof TypeError && err.message === 'fetch failed') {
        throw new MarketplaceHttpError(503, marketplaceUnavailableEnvelope(undefined, undefined, marketplaceServiceForPath(path)));
      }
      throw err;
  } finally {
    clearTimeout(timer);
  }
}

function marketplaceServiceForPath(path: string): string {
  return path === '/catalog' ? 'Marketplace catalog' : 'Marketplace service';
}

function marketplaceUnavailableEnvelope(status?: number, timeout?: string, service = 'Marketplace service'): ErrorEnvelope {
  return createErrorEnvelope('KB_SERVICE_UNAVAILABLE', {
    details: {
      service,
      ...(status ? { status: String(status) } : {}),
      ...(timeout ? { timeout } : {}),
    },
    message: `The ${service} is unavailable.`,
    hint: 'Check the Marketplace service address and status, then retry the command.',
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asErrorEnvelope(value: Record<string, unknown>): ErrorEnvelope {
  if (
    typeof value.code === 'string' &&
    typeof value.area === 'string' &&
    typeof value.stage === 'string' &&
    (value.severity === 'error' || value.severity === 'warning') &&
    typeof value.retryable === 'boolean' &&
    typeof value.message === 'string' &&
    typeof value.hint === 'string'
  ) {
    return value as unknown as ErrorEnvelope;
  }
  return createErrorEnvelope('KB_RUNTIME_UNEXPECTED', {
    message: typeof value.message === 'string' ? value.message : 'Marketplace request failed.',
    hint: typeof value.hint === 'string' ? value.hint : 'Check the Marketplace service and retry the command.',
    details: value.details && typeof value.details === 'object' && !Array.isArray(value.details)
      ? value.details as Record<string, unknown>
      : undefined,
  });
}

async function readMarketplaceError(response: Response): Promise<ErrorEnvelope> {
  let body: unknown;
  try {
    body = JSON.parse(await response.text()) as unknown;
  } catch {
    body = undefined;
  }
  const error = isRecord(body) && isRecord(body.error) ? body.error : body;
  if (isRecord(error)) { return asErrorEnvelope(error); }
  return createErrorEnvelope('KB_RUNTIME_UNEXPECTED', {
    message: `Marketplace request failed with HTTP ${response.status}`,
    hint: 'Check the installed platform with "kb-create status" and retry the command.',
  });
}

export async function post<T = unknown>(path: string, body: Record<string, unknown>): Promise<T> {
  return request<T>('POST', path, body);
}

export async function patch<T = unknown>(path: string, body: Record<string, unknown>): Promise<T> {
  return request<T>('PATCH', path, body);
}

export async function del<T = unknown>(path: string, body?: Record<string, unknown>): Promise<T> {
  return request<T>('DELETE', path, body);
}

export async function get<T = unknown>(path: string, params?: Record<string, string>): Promise<T> {
  return request<T>('GET', path, undefined, params);
}
