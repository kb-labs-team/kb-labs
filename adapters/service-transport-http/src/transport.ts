import { Pool } from 'undici';
import type {
  IServiceTransport,
  ServiceConnectionInfo,
  ProjectServiceConnectionInfo,
  ServiceListenAddress,
  ServiceTransportRequest,
  ServiceTransportResponse,
  ServiceTransportStream,
  ServiceTransportHealth,
} from '@kb-labs/sdk';

const DEFAULT_MAX_RESPONSE_BYTES = 32 * 1024 * 1024; // 32 MiB
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

interface ServiceEndpointConfig {
  url: string;
  socketPath?: string;
  timeoutMs?: number;
  bodyTimeoutMs?: number;
  offsetApplied?: boolean;
}

export interface HttpServiceTransportConfig {
  services: Record<string, ServiceEndpointConfig>;
  /** Cloud addresses keyed by project id and project service id. */
  projectServices?: Record<string, Record<string, {
    url: string;
    socketPath?: string;
  }>>;
  /**
   * Per-environment TCP port shift, added to every service url's port. Sockets
   * are unaffected (they isolate via KB_SOCKET_HASH path, not port). This is a
   * LOCAL mechanism for running multiple environments on one host; in
   * cloud/k8s the offset is 0 and isolation comes from namespace/DNS. Falls
   * back to the KB_NET_OFFSET env var when not set in config.
   */
  offset?: number;
  /** Maximum response body size in bytes for `call()` (default: 32 MiB). */
  maxResponseBytes?: number;
  /** Default request timeout in ms (headers and non-stream body fallback). */
  timeoutMs?: number;
  /** Default body timeout in ms for `call()` (and `stream()` if explicitly set). */
  bodyTimeoutMs?: number;
}

/**
 * Shift the port of a TCP url by offset, leaving scheme/host/path intact.
 * No-op for offset 0, urls without an explicit port (e.g. socket placeholders),
 * or unparseable urls. Throws RangeError if the shifted port falls outside 1..65535.
 * The single helper used for both route and bind so the two never drift.
 */
export function applyPortOffset(url: string, offset: number): string {
  if (!offset) {
    return url;
  }
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  if (!u.port) {
    return url;
  }
  const nextPort = Number(u.port) + offset;
  if (!Number.isInteger(nextPort) || nextPort < 1 || nextPort > 65535) {
    throw new RangeError(
      `Shifted port ${nextPort} for "${url}" with offset ${offset} is out of valid range 1..65535`,
    );
  }
  u.port = String(nextPort);
  return u.toString().replace(/\/$/, '');
}

async function readBodyAsText(
  body: AsyncIterable<Uint8Array | string> & { destroy?: (err?: Error) => void },
  maxBytes: number,
): Promise<string> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of body) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk);
    totalBytes += buf.byteLength;
    if (totalBytes > maxBytes) {
      body.destroy?.();
      throw new Error(`Response body exceeded maximum allowed size of ${maxBytes} bytes`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, totalBytes).toString('utf8');
}

function sanitizeOutgoingHeaders(
  metadata: Record<string, string> | undefined,
  hasJsonPayload: boolean,
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (metadata) {
    for (const [key, value] of Object.entries(metadata)) {
      const lower = key.toLowerCase();
      if (lower === 'http-method' || lower === 'host') {
        continue;
      }
      if (hasJsonPayload && lower === 'content-type') {
        continue;
      }
      headers[key] = value;
    }
  }
  if (hasJsonPayload) {
    headers['content-type'] = 'application/json';
  }
  return headers;
}

function getHttpMethodOverride(metadata: Record<string, string> | undefined): string | undefined {
  if (!metadata) {
    return undefined;
  }
  if (metadata['http-method'] !== undefined) {
    return metadata['http-method'];
  }
  for (const [key, value] of Object.entries(metadata)) {
    if (key.toLowerCase() === 'http-method') {
      return value;
    }
  }
  return undefined;
}

function assertResolvedSocketPath(socketPath: string, serviceId: string): void {
  if (/\$\{[^}]+\}/.test(socketPath)) {
    throw new Error(
      `Service "${serviceId}" has an unresolved placeholder in socketPath: "${socketPath}". ` +
      `Check that the required environment variable is set (e.g. KB_SOCKET_HASH).`,
    );
  }
}

export class HttpServiceTransport implements IServiceTransport {
  private readonly pools = new Map<string, Pool>();
  private readonly streamPools = new Map<string, Pool>();
  private readonly services = new Map<string, ServiceEndpointConfig>();
  private readonly offset: number;
  private readonly maxResponseBytes: number;
  private readonly timeoutMs: number;
  private readonly bodyTimeoutMs?: number;

  constructor(private readonly config: HttpServiceTransportConfig) {
    this.offset = config.offset ?? (Number(process.env.KB_NET_OFFSET) || 0);
    this.maxResponseBytes =
      typeof config.maxResponseBytes === 'number' && Number.isFinite(config.maxResponseBytes) && config.maxResponseBytes > 0
        ? config.maxResponseBytes
        : DEFAULT_MAX_RESPONSE_BYTES;
    this.timeoutMs =
      typeof config.timeoutMs === 'number' && Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
        ? config.timeoutMs
        : DEFAULT_REQUEST_TIMEOUT_MS;
    this.bodyTimeoutMs = config.bodyTimeoutMs;
    for (const [id, svc] of Object.entries(config.services)) {
      const cloned: ServiceEndpointConfig = { ...svc };
      this.services.set(id, cloned);
      // Socket services route via socketPath; their url is a placeholder, so
      // the offset is harmlessly skipped. TCP services get the shifted url.
      const base = cloned.socketPath ? cloned.url : applyPortOffset(cloned.url, this.offset);
      const poolOpts = {
        ...(cloned.socketPath ? { socketPath: cloned.socketPath } : {}),
        pipelining: 0,
      };
      this.pools.set(id, new Pool(base, { ...poolOpts, connections: 10 }));
      this.streamPools.set(id, new Pool(base, { ...poolOpts, connections: 50 }));
    }
  }

  /** Publishes a module's actual ephemeral bind address into this transport. */
  async publishListenAddress(
    serviceId: string,
    address: { host: string; port: number },
  ): Promise<void> {
    const previousRpc = this.pools.get(serviceId);
    const previousStream = this.streamPools.get(serviceId);
    const existing = this.services.get(serviceId);
    const authorityHost = address.host.includes(':') ? `[${address.host}]` : address.host;
    const nextConfig: ServiceEndpointConfig = {
      ...existing,
      url: `http://${authorityHost}:${address.port}`,
      offsetApplied: true,
    };
    this.services.set(serviceId, nextConfig);
    const poolOpts = {
      ...(nextConfig.socketPath ? { socketPath: nextConfig.socketPath } : {}),
      pipelining: 0,
    };
    this.pools.set(serviceId, new Pool(nextConfig.url, { ...poolOpts, connections: 10 }));
    this.streamPools.set(serviceId, new Pool(nextConfig.url, { ...poolOpts, connections: 50 }));
    await Promise.allSettled([previousRpc?.close(), previousStream?.close()]);
  }

  connectionInfo(serviceId: string): ServiceConnectionInfo | undefined {
    const svc = this.services.get(serviceId);
    if (!svc) {
      return undefined;
    }
    if (svc.socketPath) {
      assertResolvedSocketPath(svc.socketPath, serviceId);
    }
    const baseUrl = svc.socketPath || svc.offsetApplied ? svc.url : applyPortOffset(svc.url, this.offset);
    return { baseUrl, socketPath: svc.socketPath };
  }

  async resolveProjectService(
    projectId: string,
    serviceId: string,
  ): Promise<ProjectServiceConnectionInfo | undefined> {
    const service = this.config.projectServices?.[projectId]?.[serviceId];
    if (!service) {
      return undefined;
    }
    if (service.socketPath) {
      assertResolvedSocketPath(service.socketPath, serviceId);
    }
    return {
      baseUrl: service.socketPath ? service.url : applyPortOffset(service.url, this.offset),
      socketPath: service.socketPath,
      pathPrefix: '',
    };
  }

  listenAddress(serviceId: string): ServiceListenAddress | undefined {
    const svc = this.services.get(serviceId);
    if (!svc) {
      return undefined;
    }
    if (svc.socketPath) {
      assertResolvedSocketPath(svc.socketPath, serviceId);
      return { socketPath: svc.socketPath };
    }
    // Guard a url without an explicit port (would parse to 0): return undefined
    // so the caller falls back to its default port.
    let port: number;
    try {
      const rawUrl = svc.offsetApplied ? svc.url : applyPortOffset(svc.url, this.offset);
      const u = new URL(rawUrl);
      if (!u.port) {
        return undefined;
      }
      port = Number(u.port);
    } catch {
      return undefined;
    }
    return { port };
  }

  async call(serviceId: string, req: ServiceTransportRequest): Promise<ServiceTransportResponse> {
    const { statusCode, headers, body } = await this._request(serviceId, req, false);
    const text = await readBodyAsText(body, this.maxResponseBytes);
    let payload: unknown;
    if (text.length === 0) {
      payload = undefined;
    } else {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = text;
      }
    }
    return {
      ok: statusCode >= 200 && statusCode < 300,
      statusCode,
      payload,
      metadata: headers as Record<string, string>,
    };
  }

  async stream(serviceId: string, req: ServiceTransportRequest): Promise<ServiceTransportStream> {
    const { statusCode, headers, body } = await this._request(serviceId, req, true);
    return {
      ok: statusCode >= 200 && statusCode < 300,
      statusCode,
      body: body as unknown as AsyncIterable<Uint8Array>,
      metadata: headers as Record<string, string>,
    };
  }

  private async _request(serviceId: string, req: ServiceTransportRequest, isStream: boolean) {
    const pool = isStream ? this.streamPools.get(serviceId) : this.pools.get(serviceId);
    if (!pool) {
      throw new Error(`Unknown service: ${serviceId}`);
    }

    const svc = this.services.get(serviceId)!;
    const hasPayload = req.payload !== undefined;
    const method = getHttpMethodOverride(req.metadata) ?? (hasPayload ? 'POST' : 'GET');
    const headersTimeout = req.timeoutMs ?? svc.timeoutMs ?? this.timeoutMs;
    const bodyTimeout = isStream
      ? (svc.bodyTimeoutMs ?? this.bodyTimeoutMs ?? 0)
      : (req.timeoutMs ?? svc.bodyTimeoutMs ?? this.bodyTimeoutMs ?? svc.timeoutMs ?? this.timeoutMs);

    return pool.request({
      method,
      path: req.path,
      headers: sanitizeOutgoingHeaders(req.metadata, hasPayload),
      body: hasPayload ? JSON.stringify(req.payload) : undefined,
      headersTimeout,
      bodyTimeout,
      signal: req.signal,
    });
  }

  async health(): Promise<ServiceTransportHealth> {
    const results: Record<string, boolean> = {};
    await Promise.allSettled(
      Array.from(this.services.keys()).map(async id => {
        try {
          const res = await this.call(id, { path: '/health' });
          results[id] = res.ok;
        } catch {
          results[id] = false;
        }
      }),
    );
    const allOk = Object.values(results).every(Boolean);
    return { status: allOk ? 'ok' : 'degraded', services: results };
  }

  /** Drain and close all connection pools. */
  async destroy(): Promise<void> {
    await Promise.allSettled([
      ...Array.from(this.pools.values()).map(pool => pool.destroy()),
      ...Array.from(this.streamPools.values()).map(pool => pool.destroy()),
    ]);
    this.pools.clear();
    this.streamPools.clear();
  }

  /** Alias for destroy(). */
  async dispose(): Promise<void> {
    return this.destroy();
  }
}
