/**
 * Gateway HTTP execution transport and host resolver.
 *
 * Pure fetch-based implementations of IExecutionTransport and IHostResolver
 * from @kb-labs/core-platform. Placed in @kb-labs/plugin-execution so
 * @kb-labs/core-runtime does not depend on @kb-labs/gateway-core.
 *
 * RemoteBackend (in plugin-execution-factory) depends only on
 * IExecutionTransport / IHostResolver and knows nothing about these classes.
 */

import type {
  IExecutionTransport,
  TransportExecutionResult,
  ExecutionRequest,
  IHostResolver,
  HostResolution,
  ExecutionTarget,
} from '@kb-labs/core-platform';

export interface RetryOn503Options {
  /** Max retry attempts on HTTP 503 (default: 30) */
  maxAttempts?: number;
  /** Delay between retries in ms (default: 1000) */
  delayMs?: number;
}

export interface GatewayDispatchTransportOptions {
  /** Full URL to POST /internal/dispatch, e.g. http://localhost:4000/internal/dispatch */
  dispatchEndpoint: string;

  /** x-internal-secret header value */
  internalSecret: string;

  /** hostId of the plugin-runtime-server registered in Gateway */
  runtimeHostId: string;

  /** Namespace for Gateway routing (default: 'default') */
  namespaceId?: string;

  /** Request timeout in ms (default: 60_000) */
  timeoutMs?: number;

  /**
   * Retry on HTTP 503 (runtime server not yet connected to Gateway).
   * When set, transport will poll until runtime server registers or attempts exhausted.
   * Useful for isolation: strict where container starts asynchronously.
   */
  retryOn503?: RetryOn503Options;
}

export class GatewayDispatchTransport implements IExecutionTransport {
  private readonly opts: Required<Pick<GatewayDispatchTransportOptions, 'dispatchEndpoint' | 'internalSecret' | 'runtimeHostId' | 'timeoutMs'>>
    & Pick<GatewayDispatchTransportOptions, 'namespaceId' | 'retryOn503'>;

  constructor(options: GatewayDispatchTransportOptions) {
    this.opts = {
      dispatchEndpoint: options.dispatchEndpoint,
      internalSecret: options.internalSecret,
      runtimeHostId: options.runtimeHostId,
      namespaceId: options.namespaceId,
      timeoutMs: options.timeoutMs ?? 60_000,
      retryOn503: options.retryOn503,
    };
  }

  async execute(request: ExecutionRequest): Promise<TransportExecutionResult> {
    const retry = this.opts.retryOn503;
    const maxAttempts = retry?.maxAttempts ?? 1;
    const delayMs = retry?.delayMs ?? 1000;

    let lastError: Error | undefined;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.opts.timeoutMs);

      try {
        const response = await fetch(this.opts.dispatchEndpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-internal-secret': this.opts.internalSecret,
          },
          body: JSON.stringify({
            hostId: this.opts.runtimeHostId,
            namespaceId: this.opts.namespaceId,
            adapter: 'execution',
            method: 'execute',
            args: [request],
          }),
          signal: controller.signal,
        });

        if (response.status === 503 && attempt < maxAttempts) {
          const body = await response.text().catch(() => '');
          lastError = new Error(`Gateway dispatch failed: HTTP 503 — ${body}`);
          await sleep(delayMs);
          continue;
        }

        if (!response.ok) {
          const body = await response.text().catch(() => '');
          throw new Error(`Gateway dispatch failed: HTTP ${response.status} — ${body}`);
        }

        const json = await response.json() as { result?: unknown };
        return { data: json.result };
      } finally {
        clearTimeout(timer);
      }
    }

    throw lastError ?? new Error('Gateway dispatch failed: max retry attempts exhausted');
  }
}

export interface GatewayHostResolverOptions {
  /** Gateway base URL (e.g., http://localhost:4000) */
  gatewayUrl: string;
  /** Internal secret for Gateway auth */
  internalSecret: string;
  /** Request timeout in ms (default: 5000) */
  timeoutMs?: number;
  /** Optional logger for diagnostics */
  logger?: { warn(msg: string, meta?: Record<string, unknown>): void };
}

export class GatewayHostResolver implements IHostResolver {
  private readonly url: string;
  private readonly secret: string;
  private readonly timeoutMs: number;
  private readonly logger?: GatewayHostResolverOptions['logger'];

  constructor(options: GatewayHostResolverOptions) {
    if (!options.internalSecret) {
      throw new Error('GatewayHostResolver: internalSecret is required');
    }
    this.url = `${options.gatewayUrl.replace(/\/$/, '')}/internal/resolve-host`;
    this.secret = options.internalSecret;
    this.timeoutMs = options.timeoutMs ?? 5000;
    this.logger = options.logger;
  }

  async resolve(target: ExecutionTarget): Promise<HostResolution | null> {
    const namespaceId = target.namespace ?? 'default';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await fetch(this.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-secret': this.secret,
        },
        body: JSON.stringify({ namespaceId, target }),
        signal: controller.signal,
      });

      if (response.status === 404) {
        return null;
      }

      if (!response.ok) {
        this.logger?.warn('Host resolution failed', { status: response.status, url: this.url });
        return null;
      }

      const body = await response.json() as Record<string, unknown>;

      // Validate response shape
      if (typeof body.hostId !== 'string' || !body.hostId) {
        this.logger?.warn('Invalid resolve-host response: missing hostId', { body });
        return null;
      }

      return {
        hostId: body.hostId,
        strategy: (typeof body.strategy === 'string' ? body.strategy : target.hostSelection ?? 'any-matching') as HostResolution['strategy'],
        namespaceId: typeof body.namespaceId === 'string' ? body.namespaceId : namespaceId,
      };
    } catch (err) {
      this.logger?.warn('Host resolution error', {
        error: err instanceof Error ? err.message : String(err),
        url: this.url,
      });
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, ms);
  });
}
