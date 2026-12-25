/**
 * PreviewHandler — node-local loopback HTTP proxy capability (`P0-5`, `S-424`).
 *
 * Proxies preview requests strictly to `http://127.0.0.1:<port><path>` on the
 * execution node so untrusted preview traffic never pivots to arbitrary hosts,
 * strips hop-by-hop headers, and returns raw response bytes base64-encoded.
 */

import type { CapabilityCall } from '@kb-labs/host-agent-contracts';

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
]);

const RESPONSE_STRIPPED_HEADERS = new Set([
  ...HOP_BY_HOP_HEADERS,
  'content-encoding',
  'set-cookie',
]);

export interface PreviewProxyRequest {
  readonly targetPort: number;
  readonly path: string;
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string | readonly string[] | undefined>>;
  readonly bodyBase64?: string;
}

export interface PreviewProxyResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly setCookies: string[];
  readonly bodyBase64: string;
}

export interface PreviewHandlerOptions {
  readonly fetchImpl?: typeof fetch;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseConnectionHeaderTokens(
  headers: Readonly<Record<string, string | readonly string[] | undefined>> | undefined,
): Set<string> {
  const tokens = new Set<string>();
  if (!headers) {
    return tokens;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== 'connection' || value === undefined) {
      continue;
    }
    const rawValues = Array.isArray(value) ? value : [value];
    for (const raw of rawValues) {
      for (const token of raw.split(',')) {
        const normalized = token.trim().toLowerCase();
        if (normalized.length > 0) {
          tokens.add(normalized);
        }
      }
    }
  }
  return tokens;
}

function buildUpstreamHeaders(
  rawHeaders: Readonly<Record<string, string | readonly string[] | undefined>> | undefined,
): Headers {
  const headers = new Headers();
  if (!rawHeaders) {
    return headers;
  }
  const connectionTokens = parseConnectionHeaderTokens(rawHeaders);

  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value === undefined) {
      continue;
    }
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || connectionTokens.has(lower)) {
      continue;
    }
    if (typeof value === 'string') {
      headers.set(key, value);
    } else {
      for (const entry of value) {
        headers.append(key, entry);
      }
    }
  }
  return headers;
}

function collectResponseHeaders(upstreamHeaders: Headers): Record<string, string> {
  const connectionTokens = new Set<string>();
  const connectionValue = upstreamHeaders.get('connection');
  if (connectionValue) {
    for (const token of connectionValue.split(',')) {
      const normalized = token.trim().toLowerCase();
      if (normalized.length > 0) {
        connectionTokens.add(normalized);
      }
    }
  }

  const headers: Record<string, string> = {};
  upstreamHeaders.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (RESPONSE_STRIPPED_HEADERS.has(lower) || connectionTokens.has(lower)) {
      return;
    }
    headers[lower] = value;
  });
  return headers;
}

export class PreviewHandler {
  private readonly fetchImpl: typeof fetch;

  constructor(options: PreviewHandlerOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async handle(call: CapabilityCall): Promise<PreviewProxyResponse> {
    if (call.method !== 'request') {
      throw new Error(`Unknown preview method: ${call.method}`);
    }
    return this.proxyRequest(call.args[0]);
  }

  private async proxyRequest(rawReq: unknown): Promise<PreviewProxyResponse> {
    if (!isRecord(rawReq)) {
      throw new Error('Invalid preview request payload');
    }

    const req = rawReq as unknown as PreviewProxyRequest;
    if (!Number.isInteger(req.targetPort) || req.targetPort < 1 || req.targetPort > 65535) {
      throw new Error(`Invalid preview targetPort: ${String(req.targetPort)}`);
    }
    if (
      typeof req.path !== 'string' ||
      !req.path.startsWith('/') ||
      req.path.startsWith('//') ||
      req.path.startsWith('/\\') ||
      /[\r\n\0]/.test(req.path)
    ) {
      throw new Error(`Invalid preview path: ${String(req.path)}`);
    }

    const method = typeof req.method === 'string' && req.method.trim().length > 0
      ? req.method.trim().toUpperCase()
      : 'GET';
    const headers = buildUpstreamHeaders(req.headers);
    const hasBody =
      method !== 'GET' &&
      method !== 'HEAD' &&
      typeof req.bodyBase64 === 'string' &&
      req.bodyBase64.length > 0;
    const body = hasBody ? Buffer.from(req.bodyBase64!, 'base64') : undefined;

    const targetUrl = `http://127.0.0.1:${req.targetPort}${req.path}`;
    const upstreamRes = await this.fetchImpl(targetUrl, {
      method,
      headers,
      redirect: 'manual',
      ...(body !== undefined ? { body } : {}),
    });

    const responseHeaders = collectResponseHeaders(upstreamRes.headers);
    const setCookies =
      typeof upstreamRes.headers.getSetCookie === 'function'
        ? upstreamRes.headers.getSetCookie()
        : [];
    const bodyBuffer = Buffer.from(await upstreamRes.arrayBuffer());

    return {
      status: upstreamRes.status,
      headers: responseHeaders,
      setCookies,
      bodyBase64: bodyBuffer.toString('base64'),
    };
  }
}
